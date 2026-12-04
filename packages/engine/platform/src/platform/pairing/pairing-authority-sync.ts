/**
 * pairing/pairing-authority-sync.ts
 *
 * Offer mint/claim snapshot mutations, redacted listing views, and cluster
 * authority-record synchronization for per-pairing operator tokens.
 */
import { randomUUID } from 'node:crypto';
import type { AuthorityEntry } from '../cluster/authority-record.js';
import type { AuthorityChange, AuthorityRecordFile } from '../cluster/authority-record-file.js';
import type { CredentialRefusal } from '../security/http-auth.js';
import { logger } from '../utils/logger.js';
import { pairingPrincipalId } from './principal-ids.js';
import {
  PAIRING_OFFER_LIFETIME_MS,
  dropExpiredOffers,
  generateTokenValue,
  hashToken,
  isExpiredOffer,
  isPairingMaker,
  lastSeenField,
  makeRoomForOffer,
  ownerDeviceOf,
  type AuthenticatedPairingToken,
  type MintPairingInput,
  type MintedPairingToken,
  type PairingTokenSnapshot,
  type PublicPairingToken,
  type SharedTokenCustody,
  type StoredPairingToken,
} from './pairing-token-types.js';

export type MintMutationOutcome =
  | { readonly kind: 'minter-revoked' }
  | { readonly kind: 'cap-reached'; readonly maxPaired: number; readonly pairedCount: number }
  | { readonly kind: 'minted'; readonly value: MintedPairingToken; readonly replaced: boolean };

/**
 * Forward device-token revocations made on another machine (or another process
 * of this home) to this store's revocation listeners.
 */
export function subscribeAuthorityRecordRevocations(
  authority: AuthorityRecordFile | undefined,
  getListeners: () => ReadonlySet<(principalIds: readonly string[]) => void>,
): void {
  authority?.onChange((notice) => {
    if (notice.local && notice.change !== 'revoked') return;
    const view = authority.view();
    if (!view) return;
    const principals = [...notice.keys, ...notice.cascade]
      .filter((key) => key.startsWith('device-token:') && view.isRevoked(key))
      .map((key) => pairingPrincipalId(key.slice('device-token:'.length)));
    if (principals.length === 0) return;
    for (const listener of [...getListeners()]) {
      try {
        listener(principals);
      } catch (error) {
        logger.warn('Pairing revocation listener failed', { error: String(error) });
      }
    }
  });
}

/**
 * Apply minting rules to a locked snapshot. Returns a typed outcome so the
 * store itself constructs and throws its public domain errors.
 */
export function prepareMintMutation(
  snapshot: PairingTokenSnapshot,
  input: MintPairingInput,
  scopes: string[] | undefined,
  enforceCap: boolean,
  currentCap: () => number | null,
  now: number,
): MintMutationOutcome {
  let replaced = false;
  if (input.mintedBy !== undefined && !snapshot.tokens.some(record => record.id === input.mintedBy)) {
    return { kind: 'minter-revoked' };
  }
  dropExpiredOffers(snapshot, now);
  if (input.replacesOffer !== undefined) {
    const before = snapshot.tokens.length;
    snapshot.tokens = snapshot.tokens.filter(record => record.id !== input.replacesOffer || record.offeredUntil === undefined);
    if (snapshot.tokens.length !== before) replaced = true;
  }
  const attemptId = input.attemptId;
  const repeated = attemptId === undefined ? undefined
    : snapshot.tokens.find(record => record.offeredUntil !== undefined && record.attemptId === attemptId
      && record.mintedBy === input.mintedBy && record.client === input.client);
  if (repeated) {
    // The reply to this attempt was lost: the same offer goes out again under a
    // new secret, so nothing is added and the secret nobody received never works.
    // A new secret is a new credential incarnation, so no earlier one is carried over.
    const token = generateTokenValue();
    const reissued: StoredPairingToken = { ...repeated, tokenHash: hashToken(token), offeredUntil: now + PAIRING_OFFER_LIFETIME_MS };
    delete reissued.nativeContinuationRevision;
    snapshot.tokens = snapshot.tokens.map(record => record === repeated ? reissued : record);
    return { kind: 'minted', value: { id: reissued.id, name: reissued.name, token, createdAt: reissued.createdAt }, replaced: true };
  }
  // The Agent's credential is not a device node, so the node cap does not apply to it.
  const cap = enforceCap && input.client !== 'agent' ? currentCap() : null;
  // An offer nobody has used yet is not a paired device and does not count toward the cap.
  const paired = snapshot.tokens.filter(record => record.offeredUntil === undefined && record.client !== 'agent');
  if (cap !== null && paired.length >= cap) {
    const normalized = input.name.trim().toLowerCase();
    const existing = normalized ? paired.find(record => record.name.trim().toLowerCase() === normalized) : undefined;
    if (!existing) return { kind: 'cap-reached', maxPaired: cap, pairedCount: paired.length };
    // The working pairing stays until this offer is first used, which
    // supersedes it then; an offer that expires unused changes nothing.
    logger.info('Pairing at the device.nodes.maxPaired cap: an offer to re-pair an already paired node; it replaces that pairing at its first use', {
      name: existing.name,
      maxPaired: cap,
      pairedCount: paired.length,
    });
  }
  const token = generateTokenValue();
  makeRoomForOffer(snapshot);
  const record: StoredPairingToken = {
    id: `pair-${randomUUID()}`,
    name: input.name.trim() || 'Unnamed device',
    tokenHash: hashToken(token),
    createdAt: now,
    offeredUntil: now + PAIRING_OFFER_LIFETIME_MS,
    ...(input.mintedBy !== undefined ? { mintedBy: input.mintedBy } : {}),
    ...(attemptId !== undefined ? { attemptId } : {}),
    ...(input.client === 'agent' ? { client: 'agent' as const } : {}),
    // The user's own device through their pairing flow, never with a narrowed list or a named client (as released).
    ...(input.origin === 'owner-pairing' && scopes === undefined && input.client === undefined ? { origin: 'owner-pairing' as const } : {}),
    // A migration's mint skipped the cap; its first use does too.
    ...(!enforceCap ? { capExempt: true as const } : {}),
    ...(input.madeBy !== undefined && isPairingMaker(input.madeBy) ? { madeBy: input.madeBy } : {}),
    ...(scopes !== undefined ? { scopes } : {}),
  };
  snapshot.tokens.push(record);
  return { kind: 'minted', value: { id: record.id, name: record.name, token, createdAt: record.createdAt }, replaced };
}

/**
 * Claim an open offer inside a locked snapshot mutation, superseding a
 * same-named paired node when the paired-node cap is full.
 */
export function applyOfferClaimMutation(
  current: PairingTokenSnapshot,
  hash: string,
  now: number,
  capAtClaim: (
    offer: StoredPairingToken,
    tokens: readonly StoredPairingToken[],
  ) => { readonly refused: CredentialRefusal } | { readonly supersedes: StoredPairingToken | undefined },
  currentCap: () => number | null,
): { readonly value: StoredPairingToken | undefined; readonly changed: boolean; readonly supersededId: string | undefined } {
  const found = current.tokens.find(item => item.tokenHash === hash);
  if (!found || isExpiredOffer(found, now)) return { value: undefined, changed: false, supersededId: undefined };
  // The cap is judged on the file as it is now, so two offers used at once cannot both pass it.
  const atCap = capAtClaim(found, current.tokens);
  if ('refused' in atCap) return { value: undefined, changed: false, supersededId: undefined };
  const replaced = atCap.supersedes;
  if (replaced) {
    logger.info('Pairing at the device.nodes.maxPaired cap: a pairing code re-pairs an already paired node', {
      name: replaced.name,
      maxPaired: currentCap(),
    });
    current.tokens = current.tokens.filter(item => item.id !== replaced.id);
    if (found.mintedBy === replaced.id) found.mintedBy = undefined;
    // A device paired again keeps answering for what its old pairing minted.
    for (const item of current.tokens) if (item.mintedBy === replaced.id) item.mintedBy = found.id;
  }
  found.offeredUntil = undefined;
  found.attemptId = undefined;
  found.capExempt = undefined;
  found.lastSeenAt = now;
  return { value: found, changed: true, supersededId: replaced?.id };
}

/** Build an authenticated pairing identity from a remote authority-record entry. */
export function buildAuthenticatedAuthorityRecordToken(
  entry: AuthorityEntry<'device-token'>,
  madeFrom: (id: string) => readonly string[],
): AuthenticatedPairingToken {
  const extra = entry.public as Record<string, unknown>;
  // A device arriving from another machine of the group is taken as it is recorded (as released): every machine of the
  // group is the same user, so one marked owner-pairing is the user's own device here too.
  const remoteOwnerDevice = ownerDeviceOf(extra['origin'], extra['madeBy'], false);
  return {
    id: entry.id,
    name: entry.public.name,
    principalId: pairingPrincipalId(entry.id),
    ...(entry.public.client === 'agent' ? { client: 'agent' as const } : {}),
    ...(entry.public.scopes !== null ? { scopes: Object.freeze([...entry.public.scopes]) } : {}),
    ...(remoteOwnerDevice ? { ownerDevice: true as const, madeFromIt: madeFrom(entry.id) } : {}),
  };
}

/**
 * The principal ids of every credential made from pairing `id`: its children and theirs, in this file (`mintedBy`) and
 * on the group's authority record (`parent`). Read for an owner's device only, at its authentication.
 */
export function collectMadeFromPrincipals(
  tokens: readonly StoredPairingToken[],
  authority: AuthorityRecordFile | undefined,
  id: string,
): readonly string[] {
  const made = new Set<string>();
  const queue = [id];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const item of tokens) {
      if (item.mintedBy === parent && !made.has(item.id) && item.id !== id) {
        made.add(item.id);
        queue.push(item.id);
      }
    }
  }
  const view = authority?.view() ?? null;
  for (const key of view?.descendants(`device-token:${id}`) ?? []) {
    if (key.startsWith('device-token:')) made.add(key.slice('device-token:'.length));
  }
  return Object.freeze([...made].map((child) => pairingPrincipalId(child)));
}

/** Every claimed per-pairing token across local storage and the cluster authority record, redacted. */
export function listPairedTokens(
  tokens: readonly StoredPairingToken[],
  authority: AuthorityRecordFile | undefined,
  getPendingLastSeen: (id: string) => number | undefined,
): PublicPairingToken[] {
  const view = authority?.view() ?? null;
  const local = tokens.filter(t => t.offeredUntil === undefined && !(view?.deviceTokenRevoked(t.tokenHash) ?? false));
  const localIds = new Set(local.map((t) => t.id));
  // Devices paired on another machine of the group, live on the record.
  const elsewhere: PublicPairingToken[] = (view?.list('device-token') ?? [])
    .filter((entry) => !localIds.has(entry.id) && view!.deviceTokenByHash(entry.public.tokenHash) !== null)
    .map((entry) => {
      const extra = entry.public as Record<string, unknown>;
      return {
        id: entry.id,
        name: entry.public.name,
        createdAt: entry.public.createdAt,
        ...(typeof extra['mintedBy'] === 'string' ? { mintedBy: extra['mintedBy'] } : {}),
        ...(entry.public.client === 'agent' ? { client: 'agent' as const } : {}),
        ...(entry.public.scopes !== null ? { scopes: Object.freeze([...entry.public.scopes]) } : {}),
        // Shown as it authenticates here: another machine's word alone is not the owner's device (G2).
        origin: entry.public.client !== 'agent' && entry.public.scopes === null && ownerDeviceOf(extra['origin'], extra['madeBy'], false) ? 'owner-pairing' as const : 'automation' as const,
        ...(isPairingMaker(extra['madeBy']) ? { madeBy: extra['madeBy'] } : {}),
      };
    });
  return [
    ...local.map((t) => ({
      id: t.id,
      name: t.name,
      createdAt: t.createdAt,
      ...lastSeenField(t.lastSeenAt, getPendingLastSeen(t.id)),
      ...(t.mintedBy !== undefined ? { mintedBy: t.mintedBy } : {}),
      ...(t.client === 'agent' ? { client: 'agent' as const } : {}),
      ...(t.scopes !== undefined ? { scopes: Object.freeze([...t.scopes]) } : {}),
      // As it authenticates: a token marked owner-pairing that was made on the owner's yes to someone else is not the owner's device.
      origin: t.client === undefined && t.scopes === undefined && ownerDeviceOf(t.origin, t.madeBy, true) ? 'owner-pairing' as const : 'automation' as const,
      ...(t.madeBy !== undefined ? { madeBy: t.madeBy } : {}),
    })),
    ...elsewhere,
  ];
}

/** Open, unexpired pairing offers not already listed as paired, marked `waitingForFirstUse`. */
export function listOpenOfferTokens(
  tokens: readonly StoredPairingToken[],
  shownIds: ReadonlySet<string>,
  now: number,
): PublicPairingToken[] {
  return tokens
    .filter((t) => t.offeredUntil !== undefined && t.offeredUntil > now && !shownIds.has(t.id))
    .map((t) => ({
      id: t.id,
      name: t.name,
      createdAt: t.createdAt,
      ...(t.mintedBy !== undefined ? { mintedBy: t.mintedBy } : {}),
      ...(t.client === 'agent' ? { client: 'agent' as const } : {}),
      ...(t.scopes !== undefined ? { scopes: Object.freeze([...t.scopes]) } : {}),
      origin: t.client === undefined && t.scopes === undefined && ownerDeviceOf(t.origin, t.madeBy, true) ? 'owner-pairing' as const : 'automation' as const,
      ...(t.madeBy !== undefined ? { madeBy: t.madeBy } : {}),
      waitingForFirstUse: true as const,
    }));
}

/** Write a newly paired device to the authority record; failures are logged, the device keeps working here. */
export function publishClaimedTokenToAuthorityRecord(
  authority: AuthorityRecordFile | undefined,
  record: StoredPairingToken,
  supersededId: string | undefined,
): void {
  if (!authority) return;
  void authority.write((view) => {
    const changes: AuthorityChange<null>[] = [];
    if (!view.entry('device-token', record.id)) {
      changes.push({
        kind: 'issue',
        value: null,
        entries: [{
          kind: 'device-token',
          id: record.id,
          parent: record.mintedBy !== undefined && view.entry('device-token', record.mintedBy) ? `device-token:${record.mintedBy}` : null,
          public: {
            name: record.name,
            tokenHash: record.tokenHash,
            createdAt: record.createdAt,
            client: record.client === 'agent' ? 'agent' : 'device',
            scopes: record.scopes ?? null,
            rotationIssuedAt: record.createdAt,
            ...(record.origin === 'owner-pairing' ? { origin: 'owner-pairing' } : {}),
            ...(record.mintedBy !== undefined ? { mintedBy: record.mintedBy } : {}),
            ...(record.madeBy !== undefined ? { madeBy: record.madeBy } : {}),
          },
        }],
      });
    }
    if (supersededId !== undefined && view.entry('device-token', supersededId) && !view.entry('device-token', supersededId)!.revoked) {
      // What the old pairing minted moves to the new one first, in the same
      // write, so revoking the old pairing does not revoke them with it.
      const oldKey = `device-token:${supersededId}` as const;
      for (const child of view.list('device-token')) {
        if (child.parent === oldKey && child.id !== record.id && !view.isRevoked(`device-token:${child.id}`)) {
          changes.push({ kind: 'update', key: `device-token:${child.id}`, patch: {}, narrowsOrWidens: false, parent: `device-token:${record.id}`, value: null });
        }
      }
      changes.push({ kind: 'revoke', key: oldKey, by: 'owner', reason: 'paired again', value: null });
    }
    return changes.length === 0 ? { kind: 'none', value: null } : { kind: 'many', changes, value: null };
  }).catch((error: unknown) =>
    logger.warn('A paired device could not be written to the authority record; it works on this machine only until it is', {
      tokenId: record.id,
      error: String(error),
    }));
}

/** Rename a live device token on the authority record; returns true when written. */
export async function renameTokenInAuthorityRecord(
  authority: AuthorityRecordFile | undefined,
  id: string,
  name: string,
): Promise<boolean> {
  const trimmed = name.trim();
  const entry = authority?.view()?.entry('device-token', id);
  if (!authority || !entry || entry.revoked || !trimmed) return false;
  // A rename does not move authority: work admitted under the device stays current.
  await authority.write(() => ({ kind: 'update', key: `device-token:${id}`, patch: { name: trimmed }, narrowsOrWidens: false, value: null }));
  return true;
}

/** Revoke a device token on the authority record and merge cascaded device-token revocations. */
export async function revokeTokenInAuthorityRecord(
  authority: AuthorityRecordFile | undefined,
  id: string,
  local: { readonly revoked: boolean; readonly alsoRevoked: readonly string[] },
): Promise<{ readonly revoked: boolean; readonly alsoRevoked: readonly string[] }> {
  if (!authority) return local;
  const result = await authority.write((view) => {
    const entry = view.entry('device-token', id);
    if (!entry || entry.revoked) return { kind: 'none', value: false };
    return { kind: 'revoke', key: `device-token:${id}`, by: 'owner', reason: 'revoked by the owner', value: true };
  });
  const view = authority.view();
  // Devices it minted (a relay code or a push subscription revoked with it is not a device).
  const cascade = view
    ? view.descendants(`device-token:${id}`).filter((key) => key.startsWith('device-token:')).map((key) => key.slice('device-token:'.length))
    : [];
  return { revoked: local.revoked || result.value, alsoRevoked: [...new Set([...local.alsoRevoked, ...cascade])] };
}

export interface SharedTokenCustodyHost {
  readonly filePath: string;
  refreshIfChanged(): boolean;
  getSnapshot(): PairingTokenSnapshot;
  onRevoked(listener: (principalIds: readonly string[]) => void): () => void;
  mutate<T>(operation: (snapshot: PairingTokenSnapshot) => { readonly value: T; readonly changed: boolean }): T;
}

/**
 * Coordinates the serving daemon's shared operator token custody: fingerprinting,
 * revocation checks, and atomic replacement on local or cross-process revocation.
 */
export class SharedTokenCustodyCoordinator {
  readonly #host: SharedTokenCustodyHost;
  #custody: SharedTokenCustody | undefined;

  constructor(host: SharedTokenCustodyHost) {
    this.#host = host;
  }

  sharedTokenFingerprint(token: string): string {
    return hashToken(token.trim());
  }

  refusesSharedToken(token: string): boolean {
    return this.refusesSharedTokenFingerprint(this.sharedTokenFingerprint(token));
  }

  servesSharedTokenFingerprint(fingerprint: string): boolean | undefined {
    const served = this.#custody?.current() ?? null;
    if (served === null) return undefined;
    return this.sharedTokenFingerprint(served) === fingerprint;
  }

  refusesSharedTokenFingerprint(fingerprint: string): boolean {
    this.#host.refreshIfChanged();
    const snapshot = this.#host.getSnapshot();
    if (snapshot.legacyRevoked !== true) return false;
    const replacement = snapshot.localSharedHash;
    return replacement === undefined || fingerprint !== replacement;
  }

  revokeLegacyShared(createNotReplaceableError: (reason: string) => Error): void {
    const custody = this.#custody;
    const served = custody?.current() ?? null;
    if (custody && served !== null) {
      const refusal = custody.replacementRefusal();
      if (refusal !== null) throw createNotReplaceableError(refusal);
      this.#replaceSharedToken(custody);
      return;
    }
    this.#host.mutate(snapshot => {
      const changed = snapshot.legacyRevoked !== true || snapshot.localOwner !== undefined || snapshot.localSharedHash !== undefined;
      snapshot.legacyRevoked = true;
      delete snapshot.localOwner;
      // The replacement in use ends too; the serving daemon writes a new one when it reads this.
      delete snapshot.localSharedHash;
      return { value: undefined, changed };
    });
  }

  bind(custody: SharedTokenCustody): () => void {
    this.#custody = custody;
    // Deferred: the listener runs inside a write that still holds the owner lock.
    const stop = this.#host.onRevoked(principalIds => {
      if (principalIds.includes('shared-token')) queueMicrotask(() => this.#completeSharedRevocation());
    });
    this.#completeSharedRevocation();
    return () => {
      stop();
      if (this.#custody === custody) this.#custody = undefined;
    };
  }

  /** Replace the served value when this store refuses it; a failure is logged and retried at the next read of a revocation. */
  #completeSharedRevocation(): void {
    const custody = this.#custody;
    const served = custody?.current() ?? null;
    if (!custody || served === null || !this.refusesSharedToken(served)) return;
    const refusal = custody.replacementRefusal();
    if (refusal !== null) {
      logger.warn('The shared operator token was revoked and the daemon cannot replace the value it serves; it no longer signs in', { reason: refusal });
      return;
    }
    try {
      this.#replaceSharedToken(custody);
    } catch (error) {
      logger.error('The revoked shared operator token could not be replaced; apps on this machine are refused until the daemon restarts', {
        path: this.#host.filePath,
        error: String(error),
      });
    }
  }

  /** Record the revocation with the new value's hash, then let the custody write and serve it. */
  #replaceSharedToken(custody: SharedTokenCustody): void {
    custody.replace(token => {
      const replacement = hashToken(token);
      this.#host.mutate(snapshot => {
        snapshot.legacyRevoked = true;
        snapshot.localSharedHash = replacement;
        delete snapshot.localOwner;
        return { value: undefined, changed: true };
      });
    });
  }
}
