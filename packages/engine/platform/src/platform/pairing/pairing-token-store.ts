/**
 * pairing/pairing-token-store.ts
 *
 * Per-pairing operator tokens: every device/browser that pairs mints its OWN
 * named, individually-revocable token, instead of everyone sharing the one
 * operator token. Revoking one device leaves the others working.
 *
 * Custody: only a SHA-256 hash of each token is persisted. The plaintext secret
 * is returned exactly once, at mint time (for the QR / pairing hand-off); after
 * that the daemon authenticates by hashing the presented token and looking the
 * hash up, so the listable record never contains the secret. `list()` hands
 * back name / created / last-seen only, never the hash, never the secret.
 *
 * Revocation is immediate: `revoke()` deletes the record, so the very next
 * `authenticate()` of that token misses and the request is unauthorized. A
 * token minted by a paired device records that device (`mintedBy`), and
 * revoking the device revokes every token it minted, so cutting off a lost
 * phone cannot leave a credential it handed out behind.
 *
 * The shared operator token (authenticated elsewhere) keeps working until it
 * is revoked here via `revokeLegacyShared()`; a client on the shared token
 * calls `mintForMigration()` once to move to its own per-device token.
 * Revoking replaces the token: the serving daemon writes a new value to its
 * home, where this machine's own apps read it, and this store keeps that
 * value's hash, so every copy handed to another device is dead and the apps
 * on the daemon's machine stay signed in.
 *
 * The owner's own machine needs no pairing: its apps hold the shared token,
 * and the transport, having seen that token arrive from the daemon's own
 * machine, asks for the local native owner (`ensureLocalNativeOwner`). That
 * is one stable record, made once, which native work, the work ledger and
 * continuation grants are bound to the way they are bound to a pairing. A
 * revocation of the shared token ends it; the next use makes a new one.
 *
 * A pairing minted with `client: 'agent'` is the GoodVibes Agent's credential
 * for the calls it makes on the owner's behalf. The transport reports it as
 * its own credential kind, so a call made with it is judged as the Agent's
 * whatever its body says. It is not a device: it does not count toward
 * `device.nodes.maxPaired`.
 *
 * A minted token is an offer until its first use: it is not listed as a
 * device and does not count toward `device.nodes.maxPaired`, and when nobody
 * uses it within {@link PAIRING_OFFER_LIFETIME_MS} it stops authenticating and
 * is dropped at the next write (the released offer's own lifetime). A pairing
 * screen that mints again replaces its own earlier unused offer, a client that
 * repeats a pairing attempt whose reply it lost gets that attempt's offer
 * re-issued, a revoke removes it, and past {@link MAX_OPEN_OFFERS} unused
 * offers the oldest goes at the next mint, so none adds a second live
 * credential without bound. The first authentication claims it (one write
 * per device); that claim adds a device, so it is bounded by
 * `device.nodes.maxPaired` exactly as a mint is, and a refused claim leaves the
 * offer usable. After that, last-seen is stamped in memory and written with the
 * next write or by a timer, never inside a request. With managed token rotation
 * on ({@link PairingTokenManager.setRotationLimit}), a device token older than
 * the limit is refused here, the owner of "may this token authenticate", and
 * {@link PairingTokenManager.describeRefusal} names its age and the re-pair step.
 *
 * Storage is synchronous JSON at mode 0600 (the same custody posture as the
 * shared operator token file), because the auth path that consults it is itself
 * synchronous. Every writer reloads under a shared ownership lock, persists
 * atomically, then publishes its new in-memory index. Native launches hold the
 * same lock across their final authorization/launch boundary.
 */
import type { AuthorityRecordFile } from '../cluster/authority-record-file.js';
import { matchesSharedToken, type CredentialRefusal } from '../security/http-auth.js';
import { logger } from '../utils/logger.js';
import type { RevisionSource } from '../utils/revision.js';
import {
  SharedTokenCustodyCoordinator,
  applyOfferClaimMutation,
  buildAuthenticatedAuthorityRecordToken,
  collectMadeFromPrincipals,
  listOpenOfferTokens,
  listPairedTokens,
  prepareMintMutation,
  publishClaimedTokenToAuthorityRecord,
  renameTokenInAuthorityRecord,
  revokeTokenInAuthorityRecord,
  subscribeAuthorityRecordRevocations,
} from './pairing-authority-sync.js';
import { PairingNativeAuthority } from './pairing-native-continuations.js';
import { PairingSnapshotStore } from './pairing-snapshot-store.js';
import { readLegacySharedRevoked } from './pairing-token-storage.js';
import {
  DAY_MS,
  LOCAL_OWNER_CREDENTIAL,
  PAIRING_OFFER_LIFETIME_MS,
  SHARED_TOKEN_PREFIX,
  TOKEN_PREFIX,
  hashToken,
  isExpiredOffer,
  isPairingAttemptId,
  isPairingTokenShape,
  ownerDeviceOf,
  recordIssuedAt,
  withMintedDescendants,
  type AuthenticatedNativePairingToken,
  type AuthenticatedPairingToken,
  type MintPairingInput,
  type MintedPairingToken,
  type NativeContinuationAuthority,
  type NativeContinuationGrant,
  type NativeCredential,
  type PairingMaker,
  type PairingTokenManagerOptions,
  type PairingTokenOrigin,
  type PairingTokenSnapshot,
  type PublicPairingToken,
  type SettingsPairingAuthority,
  type SharedTokenCustody,
  type StoredPairingToken,
} from './pairing-token-types.js';
import { pairingPrincipalId } from './principal-ids.js';

export {
  LOCAL_OWNER_CREDENTIAL,
  PAIRING_OFFER_LIFETIME_MS,
  isPairingAttemptId,
  isPairingTokenShape,
  ownerDeviceOf,
  readLegacySharedRevoked,
};
export type {
  AuthenticatedNativePairingToken,
  AuthenticatedPairingToken,
  MintPairingInput,
  MintedPairingToken,
  NativeContinuationAuthority,
  NativeContinuationGrant,
  NativeCredential,
  PairingMaker,
  PairingTokenManagerOptions,
  PairingTokenOrigin,
  PublicPairingToken,
  SettingsPairingAuthority,
  SharedTokenCustody,
};

export class PairingTokenStoreBusyError extends Error {
  readonly code = 'PAIRING_TOKEN_STORE_BUSY';
  /** @param detail Which lock, and who holds it, when that is known. */
  constructor(detail?: string) {
    super(`Pairing token authority is busy or its ownership lock needs recovery${detail ? `: ${detail}` : ''}`);
    this.name = 'PairingTokenStoreBusyError';
  }
}

/**
 * A paired device asked for a token, but its own pairing is gone (revoked in
 * the meantime). Nothing is minted: a revoked device cannot hand out access.
 */
export class PairingMinterRevokedError extends Error {
  readonly code = 'PAIRING_TOKEN_NOT_FOUND';
  constructor() {
    super('This device is no longer paired, so it cannot pair another. Pair it again from the owner\'s machine.');
    this.name = 'PairingMinterRevokedError';
  }
}

/**
 * A pairing was refused because the paired-node cap is full.
 *
 * Carries the setting name, the cap and the live count so the refusal a caller
 * renders says what to change and what the current state is, rather than a bare
 * "failed". `code` is what the control-plane verbs map to their wire error.
 */
export class PairingLimitReachedError extends Error {
  readonly code = 'DEVICE_NODES_MAX_PAIRED';
  readonly setting = 'device.nodes.maxPaired';
  constructor(readonly maxPaired: number, readonly pairedCount: number) {
    super(
      `Cannot pair another device: device.nodes.maxPaired is ${maxPaired} and ${pairedCount} `
      + `${pairedCount === 1 ? 'device is' : 'devices are'} already paired. `
      + 'Unpair a device, or raise device.nodes.maxPaired.',
    );
    this.name = 'PairingLimitReachedError';
  }
}

/** The shared token cannot be revoked here, because the daemon cannot replace the value it serves with. */
export class SharedTokenNotReplaceableError extends Error {
  readonly code = 'SHARED_TOKEN_NOT_REPLACEABLE';
  constructor(reason: string) {
    super(`The shared operator token was not revoked: ${reason}`);
    this.name = 'SharedTokenNotReplaceableError';
  }
}

export class PairingTokenManager {
  private readonly filePath: string;
  private readonly authority: AuthorityRecordFile | undefined;
  private readonly readMaxPaired: (() => number | undefined) | null;
  /** Device tokens whose rotation refusal was already logged in this process. */
  readonly #rotationRefusalsLogged = new Set<string>();
  /** The managed rotation limit in ms, read at each authentication; null or absent: no limit. */
  #rotationLimit: (() => number | null) | undefined;
  readonly #store: PairingSnapshotStore;
  readonly #nativeAuthority: PairingNativeAuthority;
  readonly #sharedCustody: SharedTokenCustodyCoordinator;

  /** True while settings authority is held by a read or owner-write fault. */
  get settingsAuthorityFaulted(): boolean { return this.#store.settingsAuthority.faulted; }

  constructor(filePath: string, options: PairingTokenManagerOptions = {}) {
    this.filePath = filePath;
    this.authority = options.authority;
    this.readMaxPaired = options.maxPaired ?? null;
    this.#store = new PairingSnapshotStore({
      filePath,
      nativeDataWriter: options.nativeDataWriter,
      createBusyError: (detail) => new PairingTokenStoreBusyError(detail),
    });
    this.#nativeAuthority = new PairingNativeAuthority({
      filePath,
      isNativePersistenceFailed: () => this.#store.nativePersistenceFailed !== false,
      markNativeOwnerPersistenceFailed: () => this.#store.markNativeOwnerPersistenceFailed(),
      ensureNativeSnapshotCurrent: () => this.#store.nativeSnapshotCurrent(),
      getSnapshot: () => this.#store.snapshot,
      getTokenByHash: (hash) => this.#store.index.get(hash),
      getIndexSize: () => this.#store.index.size,
      refusalOf: (record, now) => this.refusalOf(record, now),
      acquireOwnerLock: () => this.#store.acquireOwnerLock(),
      mutate: <T>(
        operation: (snapshot: PairingTokenSnapshot) => { readonly value: T; readonly changed: boolean },
        nativeRecovery?: boolean,
        additiveOnly?: () => boolean,
      ): T => this.#store.mutate(operation, nativeRecovery, additiveOnly),
    });
    this.#store.setPublishListener((liveIds) => this.#nativeAuthority.prunePublishedTokenRevisions(liveIds));
    this.#sharedCustody = new SharedTokenCustodyCoordinator({
      filePath,
      refreshIfChanged: () => this.#store.refreshIfChanged(),
      getSnapshot: () => this.#store.snapshot,
      onRevoked: (listener) => this.#store.onRevoked(listener),
      mutate: <T>(operation: (snapshot: PairingTokenSnapshot) => { readonly value: T; readonly changed: boolean }): T =>
        this.#store.mutate(operation),
    });
    // A revocation another machine made (or another process of this home)
    // reaches whatever holds a session or a connection under that device.
    subscribeAuthorityRecordRevocations(this.authority, () => this.#store.revocationListeners);
    this.#store.initialize();
  }

  /**
   * Pairing authority as a revision source. Another process's change shows
   * once this owner reads the file (authenticate, list, a mutation).
   */
  get revisionSource(): RevisionSource { return this.#store.revisionSource; }

  /**
   * Told the principal ids whose credential stopped being valid: a revoked or
   * replaced pairing (`pairing:<id>`) and `shared-token` when the legacy token
   * is revoked. Fires for this process's changes and for another process's
   * changes once this owner reads them. Returns the unsubscribe.
   */
  onRevoked(listener: (principalIds: readonly string[]) => void): () => void {
    return this.#store.onRevoked(listener);
  }

  /**
   * Told after the pairings changed (a device paired, an offer minted, a rename or a revoke): this
   * process's changes, and another process's once this owner reads them. Called after the write
   * that made the change has returned, never inside it. Returns the unsubscribe.
   */
  onChange(listener: () => void): () => void {
    return this.#store.onChange(listener);
  }

  /**
   * The configured cap, or null when there is none / it is unusable.
   *
   * A non-positive or non-finite value is treated as "no cap" rather than "no
   * device may ever pair": a broken setting must not lock the owner out of
   * their own daemon.
   */
  private currentCap(): number | null {
    if (!this.readMaxPaired) return null;
    let raw: number | undefined;
    try { raw = this.readMaxPaired(); } catch { return null; }
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
    return Math.floor(raw);
  }

  /**
   * How many paired device nodes exist right now, one record per node; an
   * offer nobody has used is not one, and neither is the Agent's credential.
   */
  pairedCount(): number {
    return this.#store.snapshot.tokens.filter(record => record.offeredUntil === undefined && record.client !== 'agent').length;
  }

  /**
   * Managed token rotation: `read` returns the oldest a device token may be (ms)
   * to authenticate, or null for no limit. Read at each authentication, so a
   * settings change applies on the next request. Undefined removes the limit.
   */
  setRotationLimit(read: (() => number | null) | undefined): void {
    this.#rotationLimit = read;
  }

  /**
   * What claiming `offer` against `tokens` does under `device.nodes.maxPaired`.
   * The first use of an offer adds a paired node, so it is bounded as a mint
   * is: below the cap it adds; at the cap a node already paired under the same
   * name is superseded by it; any other node is refused, and the offer stays
   * usable until it expires, so it works once a device is unpaired. The
   * Agent's credential and an offer minted for a shared-token migration are
   * exempt, as their mints were. One filter, only for an unclaimed offer.
   */
  private capAtClaim(offer: StoredPairingToken, tokens: readonly StoredPairingToken[]):
    { readonly refused: CredentialRefusal } | { readonly supersedes: StoredPairingToken | undefined } {
    if (offer.offeredUntil === undefined || offer.client === 'agent' || offer.capExempt === true) return { supersedes: undefined };
    const cap = this.currentCap();
    if (cap === null) return { supersedes: undefined };
    const paired = tokens.filter(record => record.offeredUntil === undefined && record.client !== 'agent');
    if (paired.length < cap) return { supersedes: undefined };
    const normalized = offer.name.trim().toLowerCase();
    const existing = normalized ? paired.find(record => record.name.trim().toLowerCase() === normalized) : undefined;
    if (existing) return { supersedes: existing };
    return {
      refused: {
        code: 'DEVICE_NODES_MAX_PAIRED',
        state: `device.nodes.maxPaired is ${cap} and ${paired.length} ${paired.length === 1 ? 'device is' : 'devices are'} already paired, so this pairing code cannot add another`,
        reason: 'The paired-device limit is reached',
        next: [
          "Unpair a device on the owner's machine, or raise device.nodes.maxPaired, then use this pairing code again",
        ],
      },
    };
  }

  /** Why this record does not authenticate now, or null when it does. */
  private refusalOf(record: StoredPairingToken, now: number): CredentialRefusal | null {
    if (isExpiredOffer(record, now)) {
      return {
        code: 'PAIRING_OFFER_EXPIRED',
        state: `this pairing code was not used within ${Math.round(PAIRING_OFFER_LIFETIME_MS / 60_000)} minutes of being made, so it expired`,
        reason: 'The pairing code expired unused',
        next: ["Show a new pairing code on the owner's machine and use it right away"],
      };
    }
    if (record.offeredUntil !== undefined) {
      const atCap = this.capAtClaim(record, this.#store.snapshot.tokens);
      return 'refused' in atCap ? atCap.refused : null;
    }
    return this.#rotationRefusal(record.name, record.createdAt, now);
  }

  /**
   * The managed-rotation refusal for a device token issued at `issuedAt`, or
   * null while it is inside the age `security.tokenAudit.managed` allows (or
   * no limit is set). The same rule for a token known here and one known only
   * from the authority record, so every machine of the group refuses alike.
   */
  #rotationRefusal(name: string, issuedAt: number, now: number): CredentialRefusal | null {
    let limit: number | null = null;
    try { limit = this.#rotationLimit?.() ?? null; } catch { limit = null; }
    if (limit === null || !Number.isFinite(limit) || limit <= 0 || now - issuedAt <= limit) return null;
    const ageDays = Math.floor((now - issuedAt) / DAY_MS);
    return {
      code: 'PAIRING_TOKEN_ROTATION_DUE',
      state: `the token of "${name}" is ${ageDays} days old and managed token rotation (security.tokenAudit.managed) allows ${Math.floor(limit / DAY_MS)} days`,
      reason: 'This device token is past its rotation age and no longer authenticates',
      next: ["Pair this device again from the owner's machine to get a new token, then revoke the old one"],
    };
  }

  /**
   * Why a token this store knows does not authenticate (an offer that expired
   * unused, or a device token past the managed rotation age), or null. A token
   * known only from the authority record (paired on another machine of the
   * group) is checked against the same rotation rule. For the refusal a caller
   * answers after authentication failed; never grants access.
   */
  describeRefusal(token: string): CredentialRefusal | null {
    const normalized = token.trim();
    if (!normalized.startsWith(TOKEN_PREFIX)) return null;
    const hash = hashToken(normalized);
    const record = this.#store.index.get(hash);
    if (record) return this.refusalOf(record, Date.now());
    const entry = this.authority?.view()?.deviceTokenByHash(hash);
    return entry ? this.#rotationRefusal(entry.public.name, recordIssuedAt(entry.public), Date.now()) : null;
  }

  /**
   * Why a presented credential is refused, when this store is what refuses it:
   * a device token it knows (see {@link describeRefusal}), or a shared
   * operator token after the shared token was revoked here. `sharedToken` is
   * the daemon's own copy, null when it has none. Asked only on the 401 path;
   * never grants access.
   */
  describePresentedRefusal(token: string, sharedToken: string | null): CredentialRefusal | null {
    const device = this.describeRefusal(token);
    if (device) return device;
    const normalized = token.trim();
    if (!normalized || isPairingTokenShape(normalized) || !this.isLegacyRevoked()) return null;
    const served = sharedToken !== null && matchesSharedToken(normalized, sharedToken);
    // A served value that is still refused: the revocation is recorded, its replacement not yet written.
    if (served && !this.refusesSharedToken(normalized)) return null;
    if (!served && !normalized.startsWith(SHARED_TOKEN_PREFIX)) return null;
    return {
      code: 'SHARED_TOKEN_REVOKED',
      state: served
        ? 'the shared operator token was revoked on this daemon and its replacement is not written yet'
        : 'this is not the daemon\'s shared operator token: the shared token was revoked and replaced, and only the daemon\'s own machine holds the new one',
      reason: 'This request presented a shared operator token that this daemon no longer accepts.',
      next: served
        ? ['Restart the daemon so it writes the replacement token, then retry from this machine.']
        : ['Pair this device for its own token: press Pair something in Devices and network in the GoodVibes terminal on the daemon\'s machine (or run goodvibes-daemon pair there), then use the new link.'],
    };
  }

  /**
   * Whether the shared operator token value `token` is refused here: the
   * shared token was revoked and `token` is not the replacement written for
   * this machine's own apps. One `lstat` (the file is read only when it moved)
   * and, while revoked, one hash.
   */
  refusesSharedToken(token: string): boolean {
    return this.#sharedCustody.refusesSharedToken(token);
  }

  /**
   * A shared operator token's fingerprint: its hash, as this store keeps the replacement's, never the value. A call
   * held for the owner keeps it, to tell after a restart whether the token it came with was replaced since.
   */
  sharedTokenFingerprint(token: string): string {
    return this.#sharedCustody.sharedTokenFingerprint(token);
  }

  /**
   * Whether the shared token with this fingerprint is the one this daemon serves now, however the served value came
   * to be (its stored file, a value the environment set, a replacement after a revocation): false when another value
   * is served; undefined when no serving daemon's token is bound here (a store read by another process).
   */
  servesSharedTokenFingerprint(fingerprint: string): boolean | undefined {
    return this.#sharedCustody.servesSharedTokenFingerprint(fingerprint);
  }

  /** Whether the shared token with this fingerprint is refused here now (see {@link refusesSharedToken}). */
  refusesSharedTokenFingerprint(fingerprint: string): boolean {
    return this.#sharedCustody.refusesSharedTokenFingerprint(fingerprint);
  }

  /**
   * Write the last-seen times stamped in memory. Runs on a timer when nothing
   * else wrote; a host may call it at shutdown. A failure keeps the stamps for
   * the next try and is logged once per run of failures.
   */
  flushLastSeen(): void {
    this.#store.lastSeen.flush();
  }

  captureSettingsAuthority(
    input: { readonly kind: 'shared-token'; readonly token: string } | { readonly kind: 'pairing-token'; readonly token: string },
  ): SettingsPairingAuthority | null {
    return this.#store.settingsAuthority.capture(input, (record, now) => this.refusalOf(record, now));
  }

  /**
   * One-use, synchronous current-auth boundary. The effect owner MUST call the
   * supplied check after its reentrant preparation and immediately before its
   * effect. No post-effect check may misreport an already committed operation.
   */
  withSettingsAuthority<T>(authority: SettingsPairingAuthority, operation: (assertCurrent: () => void) => T): T {
    return this.#store.settingsAuthority.withAuthority(authority, operation);
  }

  /**
   * The native identity of a pairing token, or of the owner's own machine
   * ({@link LOCAL_OWNER_CREDENTIAL}, which the transport passes only after it
   * established that credential). Never writes and never stamps last-seen.
   */
  authenticateNative(credential: NativeCredential): AuthenticatedNativePairingToken | null {
    return this.#nativeAuthority.authenticateNative(credential);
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
    return this.#nativeAuthority.nativePrincipalCurrent(principalId);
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
    return this.#nativeAuthority.ensureLocalNativeOwner();
  }

  /** Hold native ownership through the caller's workspace/ledger/launch boundary. */
  async withNativeAuthority<T>(
    credential: NativeCredential,
    expected: AuthenticatedNativePairingToken,
    operation: (assertCurrent: () => AuthenticatedNativePairingToken) => T | Promise<T>,
  ): Promise<T> {
    return this.#nativeAuthority.withNativeAuthority(credential, expected, operation);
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
    return this.#nativeAuthority.issueNativeContinuation(credential, expected, binding, assertCurrent, sourceBinding);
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
    return this.#nativeAuthority.issueNativeContinuationFromGrant(parent, consumption, expected, binding, assertCurrent, sourceBinding);
  }

  /**
   * Strict restart lookup of an actually issued grant, never adoption by token
   * ID. Reads the published snapshot once its file is known durable (one
   * `lstat` per lookup; the file is read again only when it changed).
   */
  readNativeContinuation(grant: NativeContinuationGrant, consumption?: string, watchBinding?: string): NativeContinuationAuthority | null {
    return this.#nativeAuthority.readNativeContinuation(grant, consumption, watchBinding);
  }

  async withNativeContinuation<T>(
    grant: NativeContinuationGrant,
    expected: NativeContinuationAuthority,
    operation: (assertCurrent: () => NativeContinuationAuthority) => T | Promise<T>,
  ): Promise<T> {
    return this.#nativeAuthority.withNativeContinuation(grant, expected, operation);
  }

  /** The exact resolved watch is independently retained by the issuing owner. */
  bindNativeContinuationWatch(grant: NativeContinuationGrant, watchBinding: string, assertCurrent: () => void): void {
    this.#nativeAuthority.bindNativeContinuationWatch(grant, watchBinding, assertCurrent);
  }

  /** One immutable successor binding. Repeated delivery can only reconcile it. */
  consumeNativeContinuation(grant: NativeContinuationGrant, consumption: string, assertCurrent: () => void, successorSourceBinding = consumption): void {
    this.#nativeAuthority.consumeNativeContinuation(grant, consumption, assertCurrent, successorSourceBinding);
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
    this.#nativeAuthority.revokeNativeContinuationsForSource(sourceBinding, assertCurrent, compatibility);
  }

  revokeNativeContinuation(grant: NativeContinuationGrant, watchBinding?: string): void {
    this.#nativeAuthority.revokeNativeContinuation(grant, watchBinding);
  }

  /**
   * Mint a new named per-device token. The plaintext is returned only here.
   *
   * Bounded by `device.nodes.maxPaired` when the host supplied a reader for it.
   * The rules, all of which are exercised by tests:
   *
   * - Below the cap nothing changes at all, same append, same result.
   * - At the cap, a NEW node is refused with {@link PairingLimitReachedError},
   *   which names the setting, the cap and the live count.
   * - At the cap, a node that is ALREADY paired (same name) is never refused.
   *   Its working pairing is NOT touched here: the offer supersedes it only at
   *   its first use (see {@link capAtClaim}), so a code that expires unused, or
   *   is never used, leaves the device paired and working, and the count does
   *   not creep past the cap. Nobody else's pairing is touched.
   * - Lowering the cap below the current count unpairs NO ONE: existing tokens
   *   keep authenticating; only the next NEW pairing is refused, until enough
   *   devices are unpaired to fit under the cap again.
   *
   * `mintedBy` is the pairing id of the paired device asking (from its
   * principal); absent when the owner's own machine or shared token mints.
   */
  mint(input: MintPairingInput): MintedPairingToken {
    return this.mintInternal(input, { enforceCap: true });
  }

  private mintInternal(input: MintPairingInput, options: { readonly enforceCap: boolean }): MintedPairingToken {
    let replaced = false;
    const scopes = input.scopes === undefined ? undefined : [...new Set(input.scopes.map(scope => scope.trim()).filter(Boolean))];
    return this.#store.mutate((snapshot) => {
      replaced = false;
      const outcome = prepareMintMutation(snapshot, input, scopes, options.enforceCap, () => this.currentCap(), Date.now());
      if (outcome.kind === 'minter-revoked') throw new PairingMinterRevokedError();
      if (outcome.kind === 'cap-reached') throw new PairingLimitReachedError(outcome.maxPaired, outcome.pairedCount);
      replaced = outcome.replaced;
      return { value: outcome.value, changed: true };
    }, true, () => !replaced);
  }

  /**
   * A client currently on the legacy shared token moves to its own per-device
   * token. The "one receipt" is this single return; it does NOT revoke the
   * shared token (that is a separate, explicit step).
   *
   * Deliberately EXEMPT from `device.nodes.maxPaired`: this device is already
   * using this daemon on the shared token. Refusing it would strand a working
   * device on a credential it is being asked to give up, which is a worse
   * outcome than being one over a cap that no longer describes reality. A new
   * device pairing for the first time is still bounded.
   */
  mintForMigration(input: MintPairingInput): MintedPairingToken {
    // `origin` is the caller's to state: pairing.tokens.migrate states owner-pairing only when the owner in person made
    // it (their verified program or their signed-in session moving onto its own token, maker `{owner: true}`); a migration
    // the owner said yes to for someone else is automation. The owner's pairing hand-off from their own program or
    // session states owner-pairing.
    return this.mintInternal(input, { enforceCap: false });
  }

  /** Whether `id` is an offer nobody has used yet and that has not expired. */
  isOpenOffer(id: string): boolean {
    this.#store.refreshIfChanged();
    const offeredUntil = this.#store.snapshot.tokens.find(item => item.id === id)?.offeredUntil;
    return offeredUntil !== undefined && offeredUntil > Date.now();
  }

  /**
   * Authenticate a presented token by hashing it and looking the hash up.
   * Immediate revocation: a revoked (deleted) token misses here and the caller
   * treats the request as unauthorized. An expired offer or a token past the
   * managed rotation age is refused ({@link describeRefusal} says why). The
   * first use of an offer claims it, written at once (one write per device);
   * later uses stamp last-seen in memory only.
   */
  authenticate(token: string): AuthenticatedPairingToken | null {
    const normalized = token.trim();
    if (!normalized.startsWith(TOKEN_PREFIX)) return null;
    const hash = hashToken(normalized);
    // The authority record answers first: revoked there is refused here,
    // whatever this file says; an unreadable record authenticates nothing.
    const view = this.authority ? this.authority.view() : null;
    if (this.authority && !view) return null;
    if (view?.deviceTokenRevoked(hash)) return null;
    const localReadable = this.#store.refreshIfChanged();
    let record = localReadable ? this.#store.index.get(hash) : undefined;
    if (!record) {
      // Paired on another machine of the group: the record says it is live.
      const entry = view?.deviceTokenByHash(hash);
      if (!entry) return null;
      // The managed rotation age holds on every machine of the group, not only the one that paired it.
      const rotation = this.#rotationRefusal(entry.public.name, recordIssuedAt(entry.public), Date.now());
      if (rotation) {
        if (!this.#rotationRefusalsLogged.has(entry.id)) {
          this.#rotationRefusalsLogged.add(entry.id);
          logger.warn('A paired device token past its rotation age was refused', { tokenId: entry.id, state: rotation.state, next: rotation.next[0] });
        }
        return null;
      }
      return buildAuthenticatedAuthorityRecordToken(entry, (id) => collectMadeFromPrincipals(this.#store.snapshot.tokens, this.authority, id));
    }
    const now = Date.now();
    const refusal = this.refusalOf(record, now);
    if (refusal) {
      if (refusal.code === 'PAIRING_TOKEN_ROTATION_DUE' && !this.#rotationRefusalsLogged.has(record.id)) {
        this.#rotationRefusalsLogged.add(record.id);
        logger.warn('A paired device token past its rotation age was refused', { tokenId: record.id, state: refusal.state, next: refusal.next[0] });
      }
      return null;
    }
    if (record.offeredUntil !== undefined) {
      let superseded = false;
      let supersededId: string | undefined;
      try {
        // Adds a device (and at the cap may supersede the same node's older record),
        // so a failed claim that replaced nothing is re-verifiable like a mint.
        record = this.#store.mutate(current => {
          const outcome = applyOfferClaimMutation(
            current,
            hash,
            now,
            (offer, tokens) => this.capAtClaim(offer, tokens),
            () => this.currentCap(),
          );
          superseded = outcome.supersededId !== undefined;
          supersededId = outcome.supersededId;
          return { value: outcome.value, changed: outcome.changed };
        }, true, () => !superseded);
        // The device is paired: it is on the authority record from now on, for
        // every machine of the group; a record it superseded is revoked there.
        if (record) publishClaimedTokenToAuthorityRecord(this.authority, record, supersededId);
      } catch (error) {
        // Unclaimed, the offer would expire under a device that is using it; refuse instead.
        logger.warn('Pairing token first use could not be recorded; the request is refused', { path: this.filePath, error: String(error) });
        return null;
      }
      if (!record) return null;
    } else {
      this.#store.lastSeen.stamp(record, now);
    }
    const ownerDevice = record.client === undefined && record.scopes === undefined && ownerDeviceOf(record.origin, record.madeBy, true);
    return {
      id: record.id,
      name: record.name,
      principalId: pairingPrincipalId(record.id),
      ...(record.client === 'agent' ? { client: 'agent' as const } : {}),
      ...(record.scopes !== undefined ? { scopes: Object.freeze([...record.scopes]) } : {}),
      ...(ownerDevice ? { ownerDevice: true as const, madeFromIt: collectMadeFromPrincipals(this.#store.snapshot.tokens, this.authority, record.id) } : {}),
    };
  }

  /**
   * What the owner's Devices list shows: every paired token ({@link list}), and each credential made that nobody has
   * used yet and that has not expired, marked `waitingForFirstUse`, so a credential the owner just made is on the list (and
   * can be revoked before it is used) instead of missing from it until a device first signs in with it.
   */
  listWithOffers(): PublicPairingToken[] {
    const paired = this.list();
    const shown = new Set(paired.map((token) => token.id));
    return [...paired, ...listOpenOfferTokens(this.#store.snapshot.tokens, shown, Date.now())];
  }

  /** Every per-pairing token, redacted (name / created / last-seen), never the secret. */
  list(): PublicPairingToken[] {
    // Pick up a mint or revoke made by another process; an unreadable file keeps the last good view.
    this.#store.refreshIfChanged();
    return listPairedTokens(this.#store.snapshot.tokens, this.authority, (id) => this.#store.lastSeen.get(id));
  }

  /**
   * Rename a token's user-visible label. False when the id is unknown.
   * Resolves once the name is on the authority record too, so a device paired
   * on another machine is renamed when this answers; a failed write throws.
   */
  async rename(id: string, name: string): Promise<boolean> {
    const renamed = this.#store.mutate(snapshot => {
      const record = snapshot.tokens.find(item => item.id === id);
      if (!record) return { value: false, changed: false };
      record.name = name.trim() || record.name;
      return { value: true, changed: true };
    });
    const updatedInRecord = await renameTokenInAuthorityRecord(this.authority, id, name);
    return updatedInRecord || renamed;
  }

  /**
   * Revoke a device everywhere: here, and on the authority record, so every
   * machine of the group refuses it and a machine that was away refuses it
   * when it returns. Resolves once the revocation is durable here; `alsoRevoked`
   * names what it minted, which the record revokes with it.
   */
  async revokeEverywhere(id: string): Promise<{ readonly revoked: boolean; readonly alsoRevoked: readonly string[] }> {
    const local = this.revokeWithMinted(id);
    return revokeTokenInAuthorityRecord(this.authority, id, local);
  }

  /**
   * Revoke one pairing and, with it, every pairing minted by it (directly or
   * through another), in this file only. `alsoRevoked` names the minted ones,
   * so the caller can say what else stopped working. An owner's revoke is
   * {@link revokeEverywhere}: a device left on the authority record keeps
   * authenticating; this is its local half and the control plane's fallback.
   * A persistence failure throws instead of reporting success.
   */
  revokeWithMinted(id: string): { readonly revoked: boolean; readonly alsoRevoked: readonly string[] } {
    return this.#store.mutate<{ readonly revoked: boolean; readonly alsoRevoked: readonly string[] }>(snapshot => {
      if (!snapshot.tokens.some(record => record.id === id)) return { value: { revoked: false, alsoRevoked: [] }, changed: false };
      const ids = withMintedDescendants(snapshot.tokens, id);
      snapshot.tokens = snapshot.tokens.filter(record => !ids.has(record.id));
      ids.delete(id);
      return { value: { revoked: true, alsoRevoked: [...ids] }, changed: true };
    });
  }

  /** Whether the legacy single shared token has been revoked here. */
  isLegacyRevoked(): boolean {
    this.#store.refreshIfChanged();
    return this.#store.snapshot.legacyRevoked === true;
  }

  /**
   * Revoke the shared operator token; report only persisted success. Every
   * copy handed out stops signing in, and each revoke ends the value in use:
   * once the token was revoked, revoking again replaces the replacement, so a
   * copy of it taken off this machine stops signing in too. In the serving
   * daemon (a bound {@link SharedTokenCustody}) the token is replaced in the
   * same step: the new value is recorded here, written to the daemon home
   * where this machine's apps read it, and served from then on, so those apps
   * stay signed in. Without a bound daemon only the revocation is recorded
   * (the current replacement is forgotten), and the daemon writes a new
   * replacement when it next reads this store.
   *
   * The owner's own machine's native identity and its grants end with the old
   * value; the next native use after the replacement makes a new one.
   *
   * @throws {SharedTokenNotReplaceableError} when the daemon serves a value it
   *   cannot replace (one set by the process environment); nothing is revoked.
   */
  revokeLegacyShared(): void {
    this.#sharedCustody.revokeLegacyShared((reason) => new SharedTokenNotReplaceableError(reason));
  }

  /**
   * Bind the serving daemon's shared token (see {@link SharedTokenCustody}). A
   * revocation recorded without a replacement, by another process or before
   * replacement existed, is completed now and whenever this store reads one.
   * Returns the unbind.
   */
  bindSharedTokenCustody(custody: SharedTokenCustody): () => void {
    return this.#sharedCustody.bind(custody);
  }
}
