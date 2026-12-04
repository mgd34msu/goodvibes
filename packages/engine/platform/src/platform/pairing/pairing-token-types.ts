/**
 * pairing/pairing-token-types.ts
 *
 * Shared types, constants, and pure token/snapshot helpers for per-pairing
 * operator tokens and native continuation grants. Leaf module: imports no
 * sibling pairing-token store modules.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { AuthorityRecordFile } from '../cluster/authority-record-file.js';
import type { NativeDataWriteOwner } from '../runtime/native-reader-compatibility.js';
import { LOCAL_OWNER_PRINCIPAL, pairingPrincipalId } from './principal-ids.js';

export const TOKEN_PREFIX = 'gvp_';
/** How a shared operator token begins (pairing/companion-token.ts mints them). */
export const SHARED_TOKEN_PREFIX = 'gv_';
/** The identity recorded for a pairing file that does not exist. */
export const ABSENT_FILE = 'absent';

/**
 * The owner's own machine as a native credential. Only the transport passes
 * it, after it established that the daemon's operator token arrived from the
 * daemon's own machine; no payload can name it.
 */
export const LOCAL_OWNER_CREDENTIAL: unique symbol = Symbol('goodvibes.local-owner-credential');
/** A pairing token, or the owner's own machine. */
export type NativeCredential = string | typeof LOCAL_OWNER_CREDENTIAL;
export const LOCAL_OWNER_ID_PATTERN = /^local-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a presented credential has the pairing-token shape (not whether it is valid). */
export function isPairingTokenShape(token: string): boolean {
  return token.trim().startsWith(TOKEN_PREFIX);
}

/** Stamped last-seen times are written with the next write, or after this long when nothing else writes. */
export const LAST_SEEN_FLUSH_INTERVAL_MS = 5 * 60_000;
/** How long a minted token waits for its first use before it expires unused. */
export const PAIRING_OFFER_LIFETIME_MS = 15 * 60_000;
/**
 * Unused offers kept at once: besides its lifetime, its first use claims an offer, the owner's next code on the same
 * screen replaces it (`replacesOffer`), a repeat of the same pairing attempt re-issues it, a revoke removes it, and past
 * this many the oldest unused one goes at the next mint.
 */
export const MAX_OPEN_OFFERS = 16;
export const DAY_MS = 24 * 60 * 60_000;
export const OWNER_LOCK_NAMESPACE_VERSION = 'goodvibes-pairing-owner-lock-v2\n';

export const PAIRING_ID_PATTERN = /^pair-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A client's pairing attempt id: opaque, short, printable. */
export const PAIRING_ATTEMPT_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/** Whether `value` can name a pairing attempt (see {@link MintPairingInput.attemptId}). */
export function isPairingAttemptId(value: unknown): value is string {
  return typeof value === 'string' && PAIRING_ATTEMPT_ID_PATTERN.test(value);
}

/** A per-pairing token as stored on disk, the hash, never the secret. */
export interface StoredPairingToken {
  readonly id: string;
  name: string;
  /** SHA-256 hex of the token value. The plaintext is never persisted. */
  readonly tokenHash: string;
  readonly createdAt: number;
  lastSeenAt?: number | undefined;
  /** Set while the token is an offer nobody has used; it expires unused at this time. Cleared by the first use. */
  offeredUntil?: number | undefined;
  /** The pairing that minted this one, when a paired device (not the owner's own machine) asked. */
  mintedBy?: string | undefined;
  /**
   * The client's pairing attempt this offer answers. The same attempt asked
   * again (its reply was lost) gets this offer with a new secret instead of a
   * second offer. Cleared by the first use.
   */
  attemptId?: string | undefined;
  /** Issued once per exact credential incarnation; never derived by hashing
   * another hash. Kept private alongside its original verifier, not listable. */
  nativeContinuationRevision?: { readonly id: string; readonly createdAt: number; readonly tokenHash: string };
  /** `agent`: the GoodVibes Agent's credential for the calls it makes on the owner's behalf. */
  client?: 'agent' | undefined;
  /**
   * `owner-pairing`: the user paired this device through their pairing flow (the code
   * their screen showed is what the device uses). Written when the token is minted and
   * never changed afterwards (`ownerDeviceOf`). Absent: automation (a narrowed list or a
   * named client). Either way it is the user's device, limited only by its stored scope list.
   */
  readonly origin?: 'owner-pairing' | undefined;
  /** Who made it, recorded from this release on (absent: made before this was recorded). */
  readonly madeBy?: PairingMaker | undefined;
  /**
   * Set on an offer minted for a device moving off the shared token: its first
   * use is exempt from `device.nodes.maxPaired`, as its mint was. Cleared by
   * the first use.
   */
  capExempt?: true | undefined;
  /**
   * The operator scopes this device holds, when it was paired with a narrower
   * list than full operator authority (`*` in the list is full authority).
   * Absent: full authority.
   */
  scopes?: string[] | undefined;
}

/**
 * The owner's own machine as a native authority: the stable id native work,
 * the ledger and continuation grants are bound to. `tokenHash` is a random
 * incarnation marker in the place a pairing keeps its verifier; no credential
 * hashes to it, so it never authenticates anything.
 */
export interface StoredLocalOwner {
  readonly id: string;
  readonly createdAt: number;
  readonly tokenHash: string;
  nativeContinuationRevision?: { readonly id: string; readonly createdAt: number; readonly tokenHash: string };
}

/** What a continuation grant is held by: a pairing, or the owner's own machine. */
export type NativeCustodian = StoredPairingToken | StoredLocalOwner;

export interface PairingOwnerLock {
  assertOwned(): void;
  release(): void;
}

/** Private delegation receipt. The identifier alone grants nothing. */
export interface NativeContinuationGrant {
  readonly id: string;
  readonly binding: string;
}

export interface NativeContinuationAuthority extends AuthenticatedNativePairingToken {
  readonly scopes: readonly string[];
}

export interface StoredNativeContinuationGrant extends NativeContinuationGrant {
  /** New writers supply the actual native action token as the source binding. */
  readonly sourceBindingVersion?: 2;
  readonly sourceBinding: string;
  readonly successorSourceBinding: string | null;
  readonly parent: (NativeContinuationGrant & { readonly consumption: string }) | null;
  readonly tokenId: string;
  readonly tokenRevision: string;
  readonly ownerRoot: string;
  readonly watchBinding: string | null;
  readonly scopes: readonly string[];
  readonly createdAt: number;
  readonly consumption: string | null;
  readonly revoked: boolean;
}

export interface PairingTokenSnapshot {
  /** Host-issued only, retained as tombstones after consumption/revocation. */
  continuations?: StoredNativeContinuationGrant[];
  /** Explicit native cancellation is irreversible for this exact source incarnation. */
  revokedNativeSources?: string[];

  tokens: StoredPairingToken[];
  /**
   * Once true, the shared operator token handed out before no longer
   * authenticates: only the value {@link localSharedHash} names does.
   */
  legacyRevoked?: boolean | undefined;
  /**
   * SHA-256 of the shared token value written to this machine's daemon home
   * when the old one was revoked. Absent while revoked: no shared value
   * authenticates until the serving daemon writes its replacement.
   */
  localSharedHash?: string | undefined;
  /** The owner's own machine, once one of its apps used native work. */
  localOwner?: StoredLocalOwner | undefined;
}

export class UnsupportedNativeSourceBindingError extends Error {}

/** The redacted, wire-safe view of a pairing token, no hash, no secret. */
export interface PublicPairingToken {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
  readonly lastSeenAt?: number | undefined;
  /** The paired device that minted this token; revoking it revokes this one too. */
  readonly mintedBy?: string | undefined;
  /** `agent`: the GoodVibes Agent's credential for the calls it makes on the owner's behalf. */
  readonly client?: 'agent' | undefined;
  /** The scopes this device holds when it was paired with a narrower list; absent means full operator authority. */
  readonly scopes?: readonly string[] | undefined;
  /**
   * How the token came to exist: `owner-pairing`, a device the owner paired
   * in person (it answers questions other callers raised; its own risky acts are
   * put to the owner, as anyone's); `automation`, every other token (minted through
   * the API, on the owner's yes to someone else's request, with narrowed scopes or for
   * a named client), which answers nothing.
   */
  readonly origin: PairingTokenOrigin;
  /** Who made it (recorded from this release on); absent: made before this was recorded. */
  readonly madeBy?: PairingMaker | undefined;
  /** Made and not used by any device yet (and not expired): listed so it can be seen and revoked before its first use. */
  readonly waitingForFirstUse?: true | undefined;
}

/** How a pairing token came to exist; see {@link PublicPairingToken.origin}. */
export type PairingTokenOrigin = 'owner-pairing' | 'automation';

/**
 * Who made a credential: the owner in person, or a caller (its principal id) with the owner's yes. Recorded when it is
 * made; a credential made before this was recorded has none, and holds exactly what its kind and scopes give a caller
 * that is not the owner.
 */
export type PairingMaker = { readonly owner: true } | { readonly caller: string; readonly ownersYes: true };

export function isPairingMaker(value: unknown): value is PairingMaker {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const maker = value as Record<string, unknown>;
  return (maker['owner'] === true && Object.keys(maker).length === 1)
    || (typeof maker['caller'] === 'string' && maker['caller'] !== '' && maker['ownersYes'] === true && Object.keys(maker).length === 2);
}

/** The result of minting a token, the ONLY time the plaintext secret is exposed. */
export interface MintedPairingToken {
  readonly id: string;
  readonly name: string;
  /** The plaintext token, returned once, never stored, never listed again. */
  readonly token: string;
  readonly createdAt: number;
}

export interface MintPairingInput {
  readonly name: string;
  /** The pairing id of the paired device asking; absent when the owner's own machine or the shared token mints. */
  readonly mintedBy?: string | undefined;
  /**
   * The offer this producer showed before (a pairing screen's previous QR).
   * If nobody has used it, it is removed in the same write, so one screen
   * holds one live offer however often it is opened or refreshed. A device
   * that already used it is untouched.
   */
  readonly replacesOffer?: string | undefined;
  /**
   * The client's id for this pairing attempt, sent again when it repeats a
   * request whose reply it lost. While the offer that attempt produced is
   * unused, the repeat re-issues that offer (same id, new secret; the lost
   * secret stops working) instead of adding a second one.
   */
  readonly attemptId?: string | undefined;
  /** `agent` marks the GoodVibes Agent's credential for the calls it makes on the owner's behalf. */
  readonly client?: 'agent' | undefined;
  /**
   * The operator scopes the paired device will hold, narrower than full
   * operator authority; absent (or containing `*`) is full authority.
   */
  readonly scopes?: readonly string[] | undefined;
  /**
   * `owner-pairing` only from the owner's own pairing flow. A token with
   * narrowed scopes or a named client is automation whatever is asked.
   */
  readonly origin?: PairingTokenOrigin | undefined;
  /** Who made it (the route that mints records it: the owner in person, or a caller with the owner's yes). */
  readonly madeBy?: PairingMaker | undefined;
}

/**
 * Private native authority identity. It never carries the token or its hash.
 * `local` is the owner's own machine; its principal is the operator token's.
 */
export interface AuthenticatedNativePairingToken {
  readonly kind: 'pairing-token' | 'local';
  readonly tokenId: string;
  readonly principalId: string;
  readonly authorityId: string;
  /** The unique persisted pairing ID is its incarnation, not an invented epoch. */
  readonly authorityRevision: string;
}

declare const settingsPairingAuthorityBrand: unique symbol;
/** Opaque owner-current precondition, not permission to execute an effect. */
export interface SettingsPairingAuthority {
  readonly kind: 'shared-token' | 'pairing-token';
  readonly [settingsPairingAuthorityBrand]: true;
}

export interface SettingsPairingAuthorityRecord {
  readonly kind: 'shared-token' | 'pairing-token';
  readonly hash?: string;
  readonly id?: string;
  readonly createdAt?: number;
}

/** What ordinary authentication resolves to: the identity behind the token. */
export interface AuthenticatedPairingToken {
  readonly id: string;
  readonly name: string;
  /** Stable per-token principal id (`pairing:<id>`), so step-up keys per token. */
  readonly principalId: string;
  /** `agent`: the GoodVibes Agent's credential for the calls it makes on the owner's behalf. */
  readonly client?: 'agent' | undefined;
  /** The scope list the pairing stores, when it was issued a narrower one than full operator authority. */
  readonly scopes?: readonly string[] | undefined;
  /**
   * True for a device paired through the pairing flow (see {@link PublicPairingToken.origin}): recorded `owner-pairing`,
   * on this machine or arriving from another machine of the group (`ownerDeviceOf`). It is the user's own device.
   */
  readonly ownerDevice?: true | undefined;
  /**
   * For an owner's device: the principal ids (`pairing:<id>`) of every credential made from it (its children, theirs,
   * here and on the group's authority record). A question one of them raised is never one this device answers.
   */
  readonly madeFromIt?: readonly string[] | undefined;
}

/** How the store learns the live cap. Absent ⇒ unbounded, exactly as before. */
export interface PairingTokenManagerOptions {
  readonly nativeDataWriter?: NativeDataWriteOwner | undefined;
  /**
   * Reads `device.nodes.maxPaired` at mint time. A function, not a number, so a
   * cap change takes effect on the next pairing without re-constructing the
   * store, and so this module never has to depend on ConfigManager.
   */
  readonly maxPaired?: (() => number | undefined) | undefined;
  /**
   * The authority record (cluster/authority-record-file.ts). A claimed device
   * token is written to it and its revocation is a terminal record entry, so a
   * device paired on one machine of a group works on every machine and a
   * revocation made on any machine holds on all of them. With it, this file is
   * never the only thing that says yes: a token the record holds as revoked is
   * refused whatever the file says, and a token the record holds as live is
   * accepted though this file never saw it.
   */
  readonly authority?: AuthorityRecordFile | undefined;
}

/**
 * The serving daemon's hold on the shared operator token, bound so that
 * revoking the shared token replaces it: every copy handed to another device
 * stops signing in, and this machine's own apps read the new value from the
 * daemon home and stay signed in.
 */
export interface SharedTokenCustody {
  /** The value the daemon serves with now, or null when it serves none. */
  current(): string | null;
  /** Why the served value cannot be replaced here, or null when it can. */
  replacementRefusal(): string | null;
  /**
   * Make a new value and hand it to `commit`, which records it in this store
   * before anything else changes; then write it where this machine's apps read
   * it and serve with it. A throw from `commit` leaves the old value in place.
   */
  replace(commit: (token: string) => void): void;
}

/**
 * Whether a pairing record is the user's own device: its origin is the pairing flow's. The maker and the machine it
 * was made on are a record and decide nothing.
 */
export function ownerDeviceOf(origin: unknown, _madeBy: unknown, _local: boolean): boolean {
  // As released in 3.5.0: a pairing made through the pairing flow (`origin: owner-pairing`) is the user's own device, on
  // this machine and on every machine of the group (every machine of the group is the same user). Who made it and where it
  // was made are a record only and decide nothing.
  return origin === 'owner-pairing';
}

/**
 * Continuation grants are tombstones: a consumed or revoked grant must stay so
 * its source cannot be issued again. They stop mattering only when the pairing
 * they were issued under no longer exists, because every use of such a grant
 * (read, consume, issue a child) first needs that pairing's record, and a new
 * pairing gets a new random id. So exactly the grants whose pairing is gone are
 * dropped, together with the cancelled-source tombstones that only those grants
 * referenced. Grants of a live pairing, and cancelled sources no grant ever
 * referenced, are never dropped: nothing proves they cannot be presented again.
 */
export function pruneUnpresentableContinuations(snapshot: PairingTokenSnapshot): void {
  const grants = snapshot.continuations;
  if (!grants?.length) return;
  const live = new Set(snapshot.tokens.map(token => token.id));
  if (snapshot.localOwner) live.add(snapshot.localOwner.id);
  const kept = grants.filter(grant => live.has(grant.tokenId));
  if (kept.length === grants.length) return;
  const sourcesOf = (list: readonly StoredNativeContinuationGrant[]) =>
    new Set(list.flatMap(grant => [grant.sourceBinding, grant.successorSourceBinding]).filter((value): value is string => value !== null));
  const stillReferenced = sourcesOf(kept);
  const dropped = new Set([...sourcesOf(grants.filter(grant => !live.has(grant.tokenId)))].filter(source => !stillReferenced.has(source)));
  snapshot.continuations = kept;
  if (snapshot.revokedNativeSources) snapshot.revokedNativeSources = snapshot.revokedNativeSources.filter(source => !dropped.has(source));
}

/**
 * Whether a shared token value still authenticates: it was never revoked, or
 * it was revoked and replaced by the value this machine's apps now hold.
 */
export function sharedTokenUsable(snapshot: PairingTokenSnapshot): boolean {
  return snapshot.legacyRevoked !== true || snapshot.localSharedHash !== undefined;
}

/** The pairing or local owner record a continuation grant names, while it is live. */
export function custodianOf(snapshot: PairingTokenSnapshot, id: string): NativeCustodian | undefined {
  return snapshot.tokens.find(item => item.id === id)
    ?? (snapshot.localOwner?.id === id && sharedTokenUsable(snapshot) ? snapshot.localOwner : undefined);
}

/** The native identity a custodian authenticates as. */
export function nativeIdentityOf(custodian: NativeCustodian): AuthenticatedNativePairingToken {
  if (LOCAL_OWNER_ID_PATTERN.test(custodian.id)) {
    return Object.freeze({
      kind: 'local',
      tokenId: custodian.id,
      principalId: LOCAL_OWNER_PRINCIPAL,
      authorityId: LOCAL_OWNER_PRINCIPAL,
      authorityRevision: custodian.id,
    });
  }
  const principalId = pairingPrincipalId(custodian.id);
  return Object.freeze({
    kind: 'pairing-token',
    tokenId: custodian.id,
    principalId,
    authorityId: principalId,
    authorityRevision: custodian.id,
  });
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** When a device token on the authority record was issued, for its rotation age: its rotation stamp, or its creation when an older write left none. */
export function recordIssuedAt(entry: { readonly createdAt: number; readonly rotationIssuedAt?: unknown }): number {
  return typeof entry.rotationIssuedAt === 'number' && Number.isFinite(entry.rotationIssuedAt) ? entry.rotationIssuedAt : entry.createdAt;
}

/**
 * What grants or limits access. A last-seen stamp is telemetry and changes no
 * access; an absent and a false legacy revocation, or an absent and an empty
 * grant list, are the same authority however the file was last written.
 */
export function authorityText(snapshot: PairingTokenSnapshot): string {
  return JSON.stringify(snapshot, (key, value: unknown) => key === 'lastSeenAt'
    || (key === 'legacyRevoked' && value !== true)
    || (key === 'continuations' && Array.isArray(value) && value.length === 0) ? undefined : value);
}

/** An offer nobody used within {@link PAIRING_OFFER_LIFETIME_MS}: it never authenticates and goes at the next write. */
export function isExpiredOffer(record: StoredPairingToken, now: number): boolean {
  return record.offeredUntil !== undefined && record.offeredUntil <= now;
}

/** Drop expired offers; rides on a write that is happening anyway. */
export function dropExpiredOffers(snapshot: PairingTokenSnapshot, now: number): void {
  if (snapshot.tokens.some(record => isExpiredOffer(record, now))) {
    snapshot.tokens = snapshot.tokens.filter(record => !isExpiredOffer(record, now));
  }
}

/** Room for one more offer: the oldest unused offers past MAX_OPEN_OFFERS go (a count bound beside the lifetime). */
export function makeRoomForOffer(snapshot: PairingTokenSnapshot): void {
  const open = snapshot.tokens.filter(record => record.offeredUntil !== undefined).sort((a, b) => a.createdAt - b.createdAt);
  if (open.length < MAX_OPEN_OFFERS) return;
  const gone = new Set(open.slice(0, open.length - MAX_OPEN_OFFERS + 1).map(record => record.id));
  snapshot.tokens = snapshot.tokens.filter(record => !gone.has(record.id));
}

/** The later of the written and the not yet written last-seen time, as an optional field. */
export function lastSeenField(written: number | undefined, pending: number | undefined): { readonly lastSeenAt?: number } {
  const latest = Math.max(written ?? 0, pending ?? 0);
  return latest > 0 ? { lastSeenAt: latest } : {};
}

export function generateTokenValue(): string {
  return TOKEN_PREFIX + randomBytes(24).toString('base64url');
}

/** `id` and every pairing minted, directly or through another, by it. */
export function withMintedDescendants(tokens: readonly StoredPairingToken[], id: string): Set<string> {
  const ids = new Set([id]);
  for (let grew = true; grew;) {
    grew = false;
    for (const token of tokens) {
      if (token.mintedBy !== undefined && ids.has(token.mintedBy) && !ids.has(token.id)) {
        ids.add(token.id);
        grew = true;
      }
    }
  }
  return ids;
}

/** Principals whose credential the move from `before` to `after` ended. */
export function revokedPrincipals(before: PairingTokenSnapshot, after: PairingTokenSnapshot): string[] {
  const kept = new Set(after.tokens.map(token => `${token.id}\0${token.tokenHash}`));
  const revoked = before.tokens.filter(token => !kept.has(`${token.id}\0${token.tokenHash}`)).map(token => pairingPrincipalId(token.id));
  // A revocation, and every later replacement, ends the shared value in use before it.
  if (after.legacyRevoked === true && (before.legacyRevoked !== true || before.localSharedHash !== after.localSharedHash)) {
    revoked.push('shared-token');
  }
  return revoked;
}
