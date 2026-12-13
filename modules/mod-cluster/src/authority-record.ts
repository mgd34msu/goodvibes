import { createHash } from 'node:crypto';
import {
  isValidEd25519PublicPem,
  isValidSymmetricGroupKey,
  isValidX25519KeyPair,
  isValidX25519PublicPem,
  isWrappedKeyEnvelope,
  openSealedEnvelope,
  sealForMember,
  signWithIdentity,
  verifyWithIdentity,
  type NodePublicKeys,
  type WrappedKeyEnvelope,
} from './group-crypto.ts';
import { canonicalJson } from './protocol-envelope.ts';

/**
 * 13-Kind Order-Free CRDT Authority Record + Ed25519 Identity-Class Sync lifted from
 * v3 `platform/cluster/{authority-record,authority-sync}.ts`.
 *
 * CRDT INVARIANTS:
 * - Merge is commutative, associative, and idempotent under arbitrary network reordering.
 * - Ordering is STRICTLY by logical `(revision, origin)` — NEVER wall-clock timestamps.
 * - Revocation is a terminal tombstone (`revoked`), NEVER a deletion: at equal or lower revision,
 *   a revocation tombstone ALWAYS beats an active entry; once revoked, an entry cannot be resurrected.
 * - Parent -> child cascade: if a parent entry (e.g. `member` or `device-token`) is revoked,
 *   all dependent children (e.g. `relay-route`, `push-endpoint`, `passkey`) evaluate as effectively revoked.
 */

export const AUTHORITY_KINDS = [
  'member',
  'key-epoch',
  'device-token',
  'user',
  'peer-token',
  'device-grant',
  'relay-route',
  'push-endpoint',
  'passkey',
  'budget-spend',
  'occasion-state',
  'job',
  'group',
] as const;

export type AuthorityKind = (typeof AUTHORITY_KINDS)[number];

export const LIFECYCLE_AUTHORITY_KINDS = ['member', 'key-epoch', 'group'] as const;
export type LifecycleAuthorityKind = (typeof LIFECYCLE_AUTHORITY_KINDS)[number];

export const MUTABLE_AUTHORITY_KINDS = [
  'device-token',
  'user',
  'peer-token',
  'device-grant',
  'relay-route',
  'push-endpoint',
  'passkey',
  'budget-spend',
  'occasion-state',
  'job',
] as const;

export type MutableAuthorityKind = (typeof MUTABLE_AUTHORITY_KINDS)[number];

const AUTHORITY_KIND_SET: ReadonlySet<string> = new Set<string>(AUTHORITY_KINDS);
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const CANONICAL_KEY_EPOCH_ID_PATTERN = /^[1-9]\d*$/;

export function isPrototypeAuthorityKey(value: string): boolean {
  return PROTOTYPE_KEYS.has(value);
}

function isValidAuthorityActorId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 256 &&
    value === trimmed &&
    trimmed !== '*' &&
    !trimmed.startsWith('*@') &&
    !trimmed.startsWith('@') &&
    !PROTOTYPE_KEYS.has(trimmed) &&
    !PROTOTYPE_KEYS.has(trimmed.toLowerCase())
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const ALLOWED_AUTHORITY_ENTRY_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'id',
  'revision',
  'origin',
  'state',
  'revoked',
  'parentKey',
  'parentKeys',
]);

const ALLOWED_AUTHORITY_REVOCATION_KEYS: ReadonlySet<string> = new Set([
  'revokedBy',
  'reason',
  'removedUnder',
  'at',
]);

const ALLOWED_SIGNED_AUTHORITY_DELTA_KEYS: ReadonlySet<string> = new Set([
  'groupId',
  'senderNodeId',
  'entries',
  'sealedEntries',
  'sealedKeyEpochs',
  'signature',
]);

const ALLOWED_SEALED_KEY_EPOCH_KEYS: ReadonlySet<string> = new Set([
  'gen',
  'keyBase64Url',
  'joinVerifier',
]);

/** Strict runtime validator for an incoming `AuthorityEntry`. */
export function isValidAuthorityEntry(value: unknown): value is AuthorityEntry {
  if (!isPlainRecord(value)) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (!ALLOWED_AUTHORITY_ENTRY_KEYS.has(key)) return false;
  }
  if (typeof value.kind !== 'string' || !AUTHORITY_KIND_SET.has(value.kind)) return false;
  if (
    typeof value.id !== 'string' ||
    value.id.trim().length === 0 ||
    value.id !== value.id.trim() ||
    value.id.length > 256 ||
    PROTOTYPE_KEYS.has(value.id) ||
    PROTOTYPE_KEYS.has(value.id.toLowerCase())
  ) {
    return false;
  }
  if (typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 1) {
    return false;
  }
  if (!isValidAuthorityActorId(value.origin)) {
    return false;
  }
  if (
    value.parentKey !== undefined &&
    (typeof value.parentKey !== 'string' ||
      value.parentKey.trim().length === 0 ||
      value.parentKey !== value.parentKey.trim())
  ) {
    return false;
  }
  if (value.parentKeys !== undefined) {
    if (!Array.isArray(value.parentKeys)) return false;
    for (const pk of value.parentKeys) {
      if (typeof pk !== 'string' || pk.trim().length === 0 || pk !== pk.trim()) return false;
    }
  }
  if (!isPlainRecord(value.state)) return false;
  if (value.kind === 'key-epoch') {
    if (!CANONICAL_KEY_EPOCH_ID_PATTERN.test(value.id)) return false;
    const parsedEpochId = Number(value.id);
    if (!Number.isSafeInteger(parsedEpochId) || parsedEpochId < 1) return false;
    if (value.state.gen !== undefined) {
      if (
        typeof value.state.gen !== 'number' ||
        !Number.isSafeInteger(value.state.gen) ||
        String(value.state.gen) !== value.id
      ) {
        return false;
      }
    }
  }
  if (value.kind === 'member') {
    const trimmedId = value.id.trim();
    if (
      trimmedId.length === 0 ||
      value.id !== trimmedId ||
      trimmedId === '*' ||
      trimmedId.startsWith('*@') ||
      trimmedId.startsWith('@')
    ) {
      return false;
    }
    if (value.state.nodeId !== undefined) {
      if (typeof value.state.nodeId !== 'string') return false;
      const trimmedStateNodeId = value.state.nodeId.trim();
      if (
        trimmedStateNodeId.length === 0 ||
        trimmedStateNodeId.length > 256 ||
        value.state.nodeId !== trimmedStateNodeId ||
        trimmedStateNodeId === '*' ||
        trimmedStateNodeId.startsWith('*@') ||
        trimmedStateNodeId.startsWith('@') ||
        PROTOTYPE_KEYS.has(trimmedStateNodeId) ||
        PROTOTYPE_KEYS.has(trimmedStateNodeId.toLowerCase())
      ) {
        return false;
      }
    }
    const logicalId = resolveLogicalMemberNodeId(value.id, value.state);
    const trimmedLogicalId = logicalId.trim();
    if (
      trimmedLogicalId.length === 0 ||
      logicalId !== trimmedLogicalId ||
      trimmedLogicalId === '*' ||
      trimmedLogicalId.startsWith('*@') ||
      trimmedLogicalId.startsWith('@') ||
      PROTOTYPE_KEYS.has(trimmedLogicalId) ||
      PROTOTYPE_KEYS.has(trimmedLogicalId.toLowerCase())
    ) {
      return false;
    }
  }
  if (value.revoked !== undefined) {
    if (!isPlainRecord(value.revoked)) return false;
    for (const key of Object.getOwnPropertyNames(value.revoked)) {
      if (!ALLOWED_AUTHORITY_REVOCATION_KEYS.has(key)) return false;
    }
    if (!isValidAuthorityActorId(value.revoked.revokedBy)) return false;
    if (typeof value.revoked.reason !== 'string') return false;
    if (typeof value.revoked.at !== 'number' || !Number.isFinite(value.revoked.at)) return false;
    if (value.revoked.removedUnder !== undefined && typeof value.revoked.removedUnder !== 'string') return false;
  } else if (value.kind === 'member') {
    if (
      typeof value.state.identityPublicPem !== 'string' ||
      !isValidEd25519PublicPem(value.state.identityPublicPem)
    ) {
      return false;
    }
    if (
      typeof value.state.agreementPublicPem !== 'string' ||
      !isValidX25519PublicPem(value.state.agreementPublicPem)
    ) {
      return false;
    }
  }
  return true;
}

function resolveLogicalMemberNodeId(id: string, state: Record<string, unknown>): string {
  if (typeof state.nodeId === 'string' && state.nodeId.length > 0) {
    if (id === state.nodeId || id.startsWith(`${state.nodeId}@`)) {
      return state.nodeId;
    }
  }
  const atIdx = id.indexOf('@');
  return atIdx > 0 ? id.slice(0, atIdx) : id;
}

/** Extract the logical nodeId for a `member` entry across both `member:<nodeId>` and rejoined `member:<nodeId>@<fp>` slots. */
export function logicalMemberNodeId(entry: AuthorityEntry): string {
  if (entry.kind !== 'member') return entry.id;
  return resolveLogicalMemberNodeId(entry.id, entry.state);
}

/** Return all `member` authority slots belonging to a logical `nodeId`. */
export function memberEntriesForNode(doc: AuthorityDocument, nodeId: string): AuthorityEntry[] {
  const out: AuthorityEntry[] = [];
  for (const entry of Object.values(doc.entries)) {
    if (entry.kind !== 'member') continue;
    if (logicalMemberNodeId(entry) === nodeId) {
      out.push(entry);
    }
  }
  return out;
}

/**
 * Deterministic priority ordering across multiple `member` slots belonging to the same logical `nodeId`:
 * 1. Active (non-effectively-revoked) slots strictly beat revoked slots.
 * 2. Higher `revision` wins.
 * 3. Higher finite `state.updatedAt` wins.
 * 4. Lexicographically greater `origin` wins.
 * 5. Lexicographically greater slot `id` wins.
 */
export function compareMemberSlotPriority(
  doc: AuthorityDocument,
  a: AuthorityEntry,
  b: AuthorityEntry,
): number {
  const aRev = isEffectivelyRevoked(doc, 'member', a.id);
  const bRev = isEffectivelyRevoked(doc, 'member', b.id);
  if (aRev !== bRev) return aRev ? 1 : -1;
  if (a.revision !== b.revision) return b.revision - a.revision;
  const aUpdated = typeof a.state.updatedAt === 'number' && Number.isFinite(a.state.updatedAt) ? a.state.updatedAt : 0;
  const bUpdated = typeof b.state.updatedAt === 'number' && Number.isFinite(b.state.updatedAt) ? b.state.updatedAt : 0;
  if (aUpdated !== bUpdated) return bUpdated - aUpdated;
  if (a.origin !== b.origin) return a.origin > b.origin ? -1 : 1;
  if (a.id !== b.id) return a.id > b.id ? -1 : 1;
  return 0;
}

/**
 * Single canonical selector for the authoritative active (non-effectively-revoked) `member` slot
 * of `nodeId` under `compareMemberSlotPriority`, or `null` if no active slot exists.
 */
export function selectAuthoritativeMemberSlot(
  doc: AuthorityDocument,
  nodeId: string,
): AuthorityEntry | null {
  const activeSlots = memberEntriesForNode(doc, nodeId).filter(
    (entry) => !isEffectivelyRevoked(doc, 'member', entry.id),
  );
  if (activeSlots.length === 0) return null;
  activeSlots.sort((a, b) => compareMemberSlotPriority(doc, a, b));
  return activeSlots[0] ?? null;
}

/**
 * True iff `nodeId` has an authoritative active `member` slot (`selectAuthoritativeMemberSlot`)
 * matching any expected public keys.
 */
export function isLogicalMemberActive(
  doc: AuthorityDocument,
  nodeId: string,
  expectedPublicKeys?: Partial<NodePublicKeys>,
): boolean {
  const winningSlot = selectAuthoritativeMemberSlot(doc, nodeId);
  if (!winningSlot) return false;
  if (expectedPublicKeys !== undefined) {
    if (Object.prototype.hasOwnProperty.call(expectedPublicKeys, 'identityPublicPem')) {
      if (
        typeof expectedPublicKeys.identityPublicPem !== 'string' ||
        expectedPublicKeys.identityPublicPem.length === 0 ||
        winningSlot.state.identityPublicPem !== expectedPublicKeys.identityPublicPem
      ) {
        return false;
      }
    }
    if (Object.prototype.hasOwnProperty.call(expectedPublicKeys, 'agreementPublicPem')) {
      if (
        typeof expectedPublicKeys.agreementPublicPem !== 'string' ||
        expectedPublicKeys.agreementPublicPem.length === 0 ||
        winningSlot.state.agreementPublicPem !== expectedPublicKeys.agreementPublicPem
      ) {
        return false;
      }
    }
  }
  return true;
}

/** True iff `nodeId` has at least one `member` slot and ALL of its slots are effectively revoked. */
export function isLogicalMemberRevoked(doc: AuthorityDocument, nodeId: string): boolean {
  const slots = memberEntriesForNode(doc, nodeId);
  if (slots.length === 0) return false;
  return selectAuthoritativeMemberSlot(doc, nodeId) === null;
}

export interface AuthorityRevocation {
  readonly revokedBy: string;
  readonly reason: string;
  readonly removedUnder?: string | undefined; // join-key fingerprint at removal time
  readonly at: number;
}

export interface AuthorityEntry {
  readonly kind: AuthorityKind;
  readonly id: string;
  readonly revision: number;
  readonly origin: string;
  readonly parentKey?: string | undefined; // canonical primary `${parentKind}:${parentId}` for cascade checks
  readonly parentKeys?: readonly string[] | undefined; // grow-only union of all bound parent keys when >1 distinct parents exist
  readonly state: Record<string, unknown>;
  readonly revoked?: AuthorityRevocation | undefined;
}

export interface AuthorityDocument {
  readonly groupId: string;
  readonly entries: Readonly<Record<string, AuthorityEntry>>;
}

export function authorityEntryKey(kind: AuthorityKind, id: string): string {
  return `${kind}:${id}`;
}

/** Return the sorted, deduplicated grow-only union of all valid non-empty parent keys bound to an entry. */
export function collectEntryParentKeys(
  entry: Pick<AuthorityEntry, 'parentKey' | 'parentKeys'>,
): string[] {
  const set = new Set<string>();
  if (typeof entry.parentKey === 'string' && entry.parentKey.length > 0) {
    set.add(entry.parentKey);
  }
  if (Array.isArray(entry.parentKeys)) {
    for (const pk of entry.parentKeys) {
      if (typeof pk === 'string' && pk.length > 0) {
        set.add(pk);
      }
    }
  }
  return [...set].sort();
}

function sameParentKeyList(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function applyCanonicalParents(entry: AuthorityEntry, sortedParents: readonly string[]): AuthorityEntry {
  const nextParentKey = sortedParents[0];
  const nextParentKeys = sortedParents.length > 1 ? sortedParents : undefined;
  if (entry.parentKey === nextParentKey && sameParentKeyList(entry.parentKeys, nextParentKeys)) {
    return entry;
  }
  return {
    kind: entry.kind,
    id: entry.id,
    revision: entry.revision,
    origin: entry.origin,
    ...(nextParentKey !== undefined ? { parentKey: nextParentKey } : {}),
    ...(nextParentKeys !== undefined ? { parentKeys: nextParentKeys } : {}),
    state: entry.state,
    ...(entry.revoked !== undefined ? { revoked: entry.revoked } : {}),
  };
}

function compareEntryVersion(a: AuthorityEntry, b: AuthorityEntry): number {
  const aRev = Boolean(a.revoked);
  const bRev = Boolean(b.revoked);
  if (aRev !== bRev) return aRev ? 1 : -1;
  if (a.revision !== b.revision) return a.revision > b.revision ? 1 : -1;
  if (a.origin !== b.origin) return a.origin > b.origin ? 1 : -1;
  const aPayload = canonicalJson({ state: a.state, revoked: a.revoked ?? null });
  const bPayload = canonicalJson({ state: b.state, revoked: b.revoked ?? null });
  if (aPayload !== bPayload) return aPayload > bPayload ? 1 : -1;
  return 0;
}

/**
 * Pure CRDT single-entry merge (strictly commutative, associative, and idempotent):
 * 1. Version/state winner is selected strictly by `(directRevoked > active, higher revision, lexicographic origin)` —
 *    a lower revision can NEVER roll back state or revision.
 * 2. Parent bindings merge as a grow-only union set (`parentKey = mergedParents[0]`,
 *    `parentKeys = mergedParents.length > 1 ? mergedParents : undefined`), so cascade revocation
 *    is ALWAYS preserved regardless of merge order or re-parenting attempts.
 */
export function mergeAuthorityEntry(a: AuthorityEntry, b: AuthorityEntry): AuthorityEntry {
  if (a.kind !== b.kind || a.id !== b.id) {
    throw new Error(`Cannot merge distinct authority entries ${a.kind}:${a.id} vs ${b.kind}:${b.id}`);
  }
  const winner = compareEntryVersion(a, b) >= 0 ? a : b;
  const mergedSet = new Set<string>(collectEntryParentKeys(a));
  for (const pk of collectEntryParentKeys(b)) {
    mergedSet.add(pk);
  }
  const mergedParents = [...mergedSet].sort();
  return applyCanonicalParents(winner, mergedParents);
}

function isEntryKeyEffectivelyRevoked(
  entries: Readonly<Record<string, AuthorityEntry>>,
  startKey: string,
): boolean {
  const visited = new Set<string>();
  const stack: string[] = [startKey];
  while (stack.length > 0) {
    const key = stack.pop()!;
    if (visited.has(key)) continue;
    visited.add(key);
    if (!Object.prototype.hasOwnProperty.call(entries, key)) continue;
    const entry: AuthorityEntry | undefined = entries[key];
    if (!entry) continue;
    if (entry.revoked) return true;
    for (const parent of collectEntryParentKeys(entry)) {
      if (!visited.has(parent)) {
        stack.push(parent);
      }
    }
  }
  return false;
}

function mergeEntryListIntoDocument(
  base: AuthorityDocument,
  incomingEntries: readonly AuthorityEntry[],
): AuthorityDocument {
  const merged: Record<string, AuthorityEntry> = {};
  for (const [k, entry] of Object.entries(base.entries)) {
    merged[k] = applyCanonicalParents(entry, collectEntryParentKeys(entry));
  }
  for (const incoming of incomingEntries) {
    const k = authorityEntryKey(incoming.kind, incoming.id);
    const existing = Object.prototype.hasOwnProperty.call(merged, k) ? merged[k] : undefined;
    merged[k] = existing
      ? mergeAuthorityEntry(existing, incoming)
      : applyCanonicalParents(incoming, collectEntryParentKeys(incoming));
  }
  return { groupId: base.groupId, entries: merged };
}

export function mergeAuthorityDocuments(a: AuthorityDocument, b: AuthorityDocument): AuthorityDocument {
  if (a.groupId !== b.groupId) {
    throw new Error(`Cannot merge authority records for different groups (${a.groupId} vs ${b.groupId})`);
  }
  return mergeEntryListIntoDocument(a, Object.values(b.entries));
}

export function issueAuthorityEntry(
  doc: AuthorityDocument,
  input: {
    readonly kind: AuthorityKind;
    readonly id: string;
    readonly origin: string;
    readonly parentKey?: string | undefined;
    readonly state: Record<string, unknown>;
  },
): AuthorityDocument {
  const key = authorityEntryKey(input.kind, input.id);
  const existing = Object.prototype.hasOwnProperty.call(doc.entries, key) ? doc.entries[key] : undefined;
  if (existing && isEffectivelyRevoked(doc, input.kind, input.id)) {
    throw new Error(`Authority entry "${key}" is terminally revoked and cannot be re-issued`);
  }
  if (input.parentKey !== undefined && input.parentKey.length === 0) {
    throw new Error(`Authority entry "${key}" parentKey cannot be empty`);
  }
  const existingParents = existing ? collectEntryParentKeys(existing) : [];
  if (existing && input.parentKey !== undefined) {
    if (existingParents.length === 0) {
      throw new Error(
        `Authority entry "${key}" parentKey is immutable and cannot be changed from none to "${input.parentKey}"`,
      );
    }
    if (!existingParents.includes(input.parentKey)) {
      throw new Error(
        `Authority entry "${key}" parentKey is immutable and cannot be changed from "${existingParents[0]}" to "${input.parentKey}"`,
      );
    }
  }
  const resolvedParents = existing
    ? existingParents
    : input.parentKey !== undefined
      ? [input.parentKey]
      : [];
  for (const parent of resolvedParents) {
    const visited = new Set<string>();
    const stack: string[] = [parent];
    while (stack.length > 0) {
      const cursor = stack.pop()!;
      if (cursor === key) {
        throw new Error(`Authority entry "${key}" parentKey "${parent}" creates a parent cycle`);
      }
      if (visited.has(cursor)) continue;
      visited.add(cursor);
      if (!Object.prototype.hasOwnProperty.call(doc.entries, cursor)) continue;
      const ancestor: AuthorityEntry | undefined = doc.entries[cursor];
      if (!ancestor) continue;
      if (ancestor.revoked) {
        throw new Error(`Cannot issue authority entry "${key}" under revoked parent "${parent}"`);
      }
      for (const grandparent of collectEntryParentKeys(ancestor)) {
        if (!visited.has(grandparent)) {
          stack.push(grandparent);
        }
      }
    }
  }
  if (existing && existing.revision >= Number.MAX_SAFE_INTEGER) {
    throw new Error('Authority entry revision space exhausted');
  }
  const nextParentKey = resolvedParents[0];
  const nextParentKeys = resolvedParents.length > 1 ? resolvedParents : undefined;
  const next: AuthorityEntry = {
    kind: input.kind,
    id: input.id,
    revision: (existing?.revision ?? 0) + 1,
    origin: input.origin,
    ...(nextParentKey !== undefined ? { parentKey: nextParentKey } : {}),
    ...(nextParentKeys !== undefined ? { parentKeys: nextParentKeys } : {}),
    state: input.state,
  };
  return { groupId: doc.groupId, entries: { ...doc.entries, [key]: next } };
}

export function revokeAuthorityEntry(
  doc: AuthorityDocument,
  input: {
    readonly kind: AuthorityKind;
    readonly id: string;
    readonly origin: string;
    readonly reason: string;
    readonly removedUnder?: string | undefined;
    readonly at: number;
  },
): AuthorityDocument {
  const key = authorityEntryKey(input.kind, input.id);
  const existing = Object.prototype.hasOwnProperty.call(doc.entries, key) ? doc.entries[key] : undefined;
  const existingParents = existing ? collectEntryParentKeys(existing) : [];
  const nextParentKey = existingParents[0];
  const nextParentKeys = existingParents.length > 1 ? existingParents : undefined;
  const nextRevision =
    existing && existing.revision >= Number.MAX_SAFE_INTEGER
      ? Number.MAX_SAFE_INTEGER
      : (existing?.revision ?? 0) + 1;
  const removedUnder =
    (input.removedUnder !== undefined && input.removedUnder.length > 0 ? input.removedUnder : undefined) ??
    existing?.revoked?.removedUnder;
  const next: AuthorityEntry = {
    kind: input.kind,
    id: input.id,
    revision: nextRevision,
    origin: input.origin,
    ...(nextParentKey !== undefined ? { parentKey: nextParentKey } : {}),
    ...(nextParentKeys !== undefined ? { parentKeys: nextParentKeys } : {}),
    state: existing?.state ?? {},
    revoked: {
      revokedBy: input.origin,
      reason: input.reason,
      ...(removedUnder ? { removedUnder } : {}),
      at: input.at,
    },
  };
  return { groupId: doc.groupId, entries: { ...doc.entries, [key]: next } };
}

/**
 * Determine whether an authority entry is effectively revoked (either directly tombstoned
 * or cascading from a revoked ancestor via `parentKey`).
 */
export function isEffectivelyRevoked(doc: AuthorityDocument, kind: AuthorityKind, id: string): boolean {
  return isEntryKeyEffectivelyRevoked(doc.entries, authorityEntryKey(kind, id));
}

export interface AuthorityHead {
  readonly groupId: string;
  readonly maxRevision: number;
  readonly entryCount: number;
  readonly revokedCount: number;
  readonly digest: string;
}

export function authorityDigest(doc: AuthorityDocument): string {
  return createHash('sha256').update(canonicalJson(doc)).digest('base64url');
}

export function authorityHead(doc: AuthorityDocument): AuthorityHead {
  let maxRevision = 0;
  let revokedCount = 0;
  const values = Object.values(doc.entries);
  for (const entry of values) {
    if (entry.revision > maxRevision) maxRevision = entry.revision;
    if (entry.revoked) revokedCount += 1;
  }
  return {
    groupId: doc.groupId,
    maxRevision,
    entryCount: values.length,
    revokedCount,
    digest: authorityDigest(doc),
  };
}

export interface AuthorityRollbackViolation {
  readonly key: string;
  readonly localRevision: number;
  readonly incomingRevision: number;
  readonly reason: 'resurrection' | 'revision-rollback' | 'parent-mutation';
}

/**
 * Detect attempts in an incoming delta to resurrect a revoked entry, illegally mutate/drop
 * parent bindings on an existing entry, or downgrade an entry's revision.
 * Evaluates effective revocation against the combined union of `local` + `incomingEntries`
 * tombstones so single-delta tombstone + re-parenting attacks are caught as `'resurrection'`.
 */
export function detectAuthorityRollbacks(
  local: AuthorityDocument,
  incomingEntries: readonly AuthorityEntry[],
): AuthorityRollbackViolation[] {
  const combined = mergeEntryListIntoDocument(local, incomingEntries);
  const violations: AuthorityRollbackViolation[] = [];
  for (const incoming of incomingEntries) {
    const key = authorityEntryKey(incoming.kind, incoming.id);
    const existing = Object.prototype.hasOwnProperty.call(local.entries, key) ? local.entries[key] : undefined;
    if (!existing) continue;
    const existingParents = collectEntryParentKeys(existing);
    const incomingParents = collectEntryParentKeys(incoming);
    const parentDropped = existingParents.some((p) => !incomingParents.includes(p));
    const parentChanged = !sameParentKeyList(existingParents, incomingParents);
    const combinedEffectivelyRevoked = isEntryKeyEffectivelyRevoked(combined.entries, key);
    if (
      (existing.revoked && !incoming.revoked) ||
      (combinedEffectivelyRevoked && !incoming.revoked && parentDropped)
    ) {
      violations.push({
        key,
        localRevision: existing.revision,
        incomingRevision: incoming.revision,
        reason: 'resurrection',
      });
    } else if (parentChanged) {
      violations.push({
        key,
        localRevision: existing.revision,
        incomingRevision: incoming.revision,
        reason: 'parent-mutation',
      });
    } else if (incoming.revision < existing.revision && !(incoming.revoked && !existing.revoked)) {
      violations.push({
        key,
        localRevision: existing.revision,
        incomingRevision: incoming.revision,
        reason: 'revision-rollback',
      });
    }
  }
  return violations;
}

/**
 * Compact old revoked tombstones while preserving:
 * - all active (non-revoked) entries,
 * - all `member` and `key-epoch` tombstones, and
 * - all revoked ancestors transitively referenced via `collectEntryParentKeys` from any non-revoked entry
 *   so cascade-revoked children can never be resurrected.
 */
export function compactAuthority(
  doc: AuthorityDocument,
  retentionMs: number,
  nowMs: number,
): AuthorityDocument {
  const referencedAncestors = new Set<string>();
  for (const entry of Object.values(doc.entries)) {
    if (entry.revoked) continue;
    const visited = new Set<string>();
    const stack: string[] = collectEntryParentKeys(entry);
    while (stack.length > 0) {
      const parentKey = stack.pop()!;
      if (visited.has(parentKey)) continue;
      visited.add(parentKey);
      referencedAncestors.add(parentKey);
      if (!Object.prototype.hasOwnProperty.call(doc.entries, parentKey)) continue;
      const parentEntry = doc.entries[parentKey];
      if (!parentEntry) continue;
      for (const grandparent of collectEntryParentKeys(parentEntry)) {
        if (!visited.has(grandparent)) {
          stack.push(grandparent);
        }
      }
    }
  }

  const kept: Record<string, AuthorityEntry> = {};
  for (const [key, entry] of Object.entries(doc.entries)) {
    if (
      entry.revoked &&
      entry.kind !== 'member' &&
      entry.kind !== 'key-epoch' &&
      !referencedAncestors.has(key) &&
      nowMs - entry.revoked.at > retentionMs
    ) {
      continue;
    }
    kept[key] = entry;
  }
  return { groupId: doc.groupId, entries: kept };
}

export interface SignedAuthorityDelta {
  readonly groupId: string;
  readonly senderNodeId: string;
  readonly entries: readonly AuthorityEntry[];
  readonly sealedEntries?: Readonly<Record<string, WrappedKeyEnvelope>> | undefined;
  readonly sealedKeyEpochs?: Readonly<Record<string, WrappedKeyEnvelope>> | undefined;
  readonly signature: string;
}

export const AUTHORITY_SEAL_CONTEXT = 'goodvibes-cluster-authority-v1';
export const AUTHORITY_KEY_EPOCH_CONTEXT = 'goodvibes-cluster-key-epoch-v1';

/**
 * Operational / credential authority kinds whose entries MUST be X25519-sealed per active member
 * under `AUTHORITY_SEAL_CONTEXT` whenever `activeMembers` are provided, never sent in plaintext.
 * Structural kinds (`group`, `member`, `key-epoch`) remain in `entries` so peers & evicted nodes
 * can verify roster state, tombstones, and key-epoch commitments.
 */
export const SENSITIVE_AUTHORITY_KINDS: ReadonlySet<AuthorityKind> = new Set<AuthorityKind>([
  'device-token',
  'user',
  'peer-token',
  'device-grant',
  'relay-route',
  'push-endpoint',
  'passkey',
  'budget-spend',
  'occasion-state',
  'job',
]);

export interface SealedKeyEpochMaterial {
  readonly gen: number;
  readonly keyBase64Url: string;
  readonly joinVerifier?: string | undefined;
}

/**
 * Identity-class signed authority delta builder:
 * Signed with sender's long-lived Ed25519 identity key (works even when a returning offline node
 * missed multiple symmetric group key rotations!), seals sensitive authority entries per active member
 * under `AUTHORITY_SEAL_CONTEXT`, and seals the latest symmetric group key (plus optional `joinVerifier`)
 * per active member under `AUTHORITY_KEY_EPOCH_CONTEXT`.
 */
export function buildSignedAuthorityDelta(params: {
  readonly groupId: string;
  readonly senderNodeId: string;
  readonly senderIdentityPrivatePem: string;
  readonly entries: readonly AuthorityEntry[];
  readonly currentKeyEpoch?: SealedKeyEpochMaterial | undefined;
  readonly activeMembers?: ReadonlyArray<{ readonly nodeId: string; readonly agreementPublicPem: string }> | undefined;
}): SignedAuthorityDelta {
  const hasActiveMembersList = params.activeMembers !== undefined;
  const hasActiveMembers = Boolean(params.activeMembers && params.activeMembers.length > 0);
  let clearEntries: readonly AuthorityEntry[] = params.entries;
  let sealedEntries: Record<string, WrappedKeyEnvelope> | undefined;

  if (hasActiveMembersList) {
    const publicEntries: AuthorityEntry[] = [];
    const sensitiveEntries: AuthorityEntry[] = [];
    for (const entry of params.entries) {
      if (SENSITIVE_AUTHORITY_KINDS.has(entry.kind)) {
        sensitiveEntries.push(entry);
      } else {
        publicEntries.push(entry);
      }
    }
    clearEntries = publicEntries;
    if (hasActiveMembers && sensitiveEntries.length > 0) {
      sealedEntries = {};
      const sensitivePayload = JSON.stringify(sensitiveEntries);
      for (const m of params.activeMembers!) {
        sealedEntries[m.nodeId] = sealForMember(
          m.agreementPublicPem,
          sensitivePayload,
          AUTHORITY_SEAL_CONTEXT,
        );
      }
    }
  }

  let sealedKeyEpochs: Record<string, WrappedKeyEnvelope> | undefined;
  if (params.currentKeyEpoch && hasActiveMembers) {
    sealedKeyEpochs = {};
    const epochPayload: SealedKeyEpochMaterial = {
      gen: params.currentKeyEpoch.gen,
      keyBase64Url: params.currentKeyEpoch.keyBase64Url,
      ...(params.currentKeyEpoch.joinVerifier !== undefined
        ? { joinVerifier: params.currentKeyEpoch.joinVerifier }
        : {}),
    };
    const keyPayload = JSON.stringify(epochPayload);
    for (const m of params.activeMembers!) {
      sealedKeyEpochs[m.nodeId] = sealForMember(m.agreementPublicPem, keyPayload, AUTHORITY_KEY_EPOCH_CONTEXT);
    }
  }
  const unsigned = {
    groupId: params.groupId,
    senderNodeId: params.senderNodeId,
    entries: clearEntries,
    ...(sealedEntries ? { sealedEntries } : {}),
    ...(sealedKeyEpochs ? { sealedKeyEpochs } : {}),
  };
  const signature = signWithIdentity(params.senderIdentityPrivatePem, canonicalJson(unsigned));
  return { ...unsigned, signature };
}

/**
 * Verify an Ed25519-signed identity-class authority delta against the sender's known roster public key,
 * unseal any member-addressed sensitive authority entries (`AUTHORITY_SEAL_CONTEXT`),
 * merge entries, and unseal any key epoch (+ optional `joinVerifier`) sealed for `localNodeId`.
 */
export function verifyAndApplyAuthorityDelta(params: {
  readonly doc: AuthorityDocument;
  readonly delta: SignedAuthorityDelta;
  readonly senderKeys: NodePublicKeys;
  readonly localNodeId: string;
  readonly localAgreementPrivatePem: string;
  readonly rejectRollback?: boolean | undefined;
}): {
  readonly ok: boolean;
  readonly doc: AuthorityDocument;
  readonly unsealedKeyEpoch?: SealedKeyEpochMaterial | undefined;
  readonly newlyRevokedMembers?: readonly string[] | undefined;
  readonly rollbackViolations?: readonly AuthorityRollbackViolation[] | undefined;
  readonly reason?: string | undefined;
} {
  if (
    !params.delta ||
    typeof params.delta !== 'object' ||
    Array.isArray(params.delta) ||
    typeof params.delta.groupId !== 'string' ||
    !isValidAuthorityActorId(params.delta.senderNodeId) ||
    typeof params.delta.signature !== 'string' ||
    params.delta.signature.length === 0 ||
    !Array.isArray(params.delta.entries)
  ) {
    return { ok: false, doc: params.doc, reason: 'Malformed authority delta structure' };
  }
  for (const key of Object.getOwnPropertyNames(params.delta)) {
    if (!ALLOWED_SIGNED_AUTHORITY_DELTA_KEYS.has(key)) {
      return { ok: false, doc: params.doc, reason: `Unexpected property "${key}" on authority delta` };
    }
  }
  if (params.delta.sealedEntries !== undefined && !isPlainRecord(params.delta.sealedEntries)) {
    return { ok: false, doc: params.doc, reason: 'Malformed sealedEntries in authority delta' };
  }
  if (params.delta.sealedKeyEpochs !== undefined && !isPlainRecord(params.delta.sealedKeyEpochs)) {
    return { ok: false, doc: params.doc, reason: 'Malformed sealedKeyEpochs in authority delta' };
  }
  if (params.delta.groupId !== params.doc.groupId) {
    return { ok: false, doc: params.doc, reason: 'Authority delta groupId mismatch' };
  }
  for (const entry of params.delta.entries) {
    if (!isValidAuthorityEntry(entry)) {
      return { ok: false, doc: params.doc, reason: 'Malformed entry in authority delta' };
    }
  }
  if (
    !params.senderKeys ||
    typeof params.senderKeys.identityPublicPem !== 'string' ||
    !isValidEd25519PublicPem(params.senderKeys.identityPublicPem)
  ) {
    return { ok: false, doc: params.doc, reason: 'Invalid sender Ed25519 identity public key PEM' };
  }
  // Evaluate logical member revocation & public key match strictly against the single authoritative slot
  const senderSlots = memberEntriesForNode(params.doc, params.delta.senderNodeId);
  if (senderSlots.length > 0) {
    const authoritativeSenderSlot = selectAuthoritativeMemberSlot(params.doc, params.delta.senderNodeId);
    if (!authoritativeSenderSlot) {
      return { ok: false, doc: params.doc, reason: `Revoked member "${params.delta.senderNodeId}" cannot apply authority delta` };
    }
    const keysMatch =
      typeof authoritativeSenderSlot.state.identityPublicPem === 'string' &&
      authoritativeSenderSlot.state.identityPublicPem.length > 0 &&
      authoritativeSenderSlot.state.identityPublicPem === params.senderKeys.identityPublicPem &&
      typeof authoritativeSenderSlot.state.agreementPublicPem === 'string' &&
      authoritativeSenderSlot.state.agreementPublicPem.length > 0 &&
      authoritativeSenderSlot.state.agreementPublicPem === params.senderKeys.agreementPublicPem;
    if (!keysMatch) {
      return {
        ok: false,
        doc: params.doc,
        reason: `Sender public keys do not match authoritative active member slot for "${params.delta.senderNodeId}"`,
      };
    }
  }
  const { signature, ...unsigned } = params.delta;
  if (!verifyWithIdentity(params.senderKeys.identityPublicPem, canonicalJson(unsigned), signature)) {
    return { ok: false, doc: params.doc, reason: 'Invalid Ed25519 signature on authority delta' };
  }

  // Preview public structural entries to determine whether localNodeId's agreement key was revoked or superseded
  const previewPublicDoc = mergeEntryListIntoDocument(params.doc, params.delta.entries);
  const localSlotsAfterPublic = memberEntriesForNode(previewPublicDoc, params.localNodeId);
  const authoritativeLocalAfterPublic = selectAuthoritativeMemberSlot(previewPublicDoc, params.localNodeId);
  const localAgreementSupersededOrRevoked =
    localSlotsAfterPublic.length > 0 &&
    !(
      authoritativeLocalAfterPublic !== null &&
      typeof authoritativeLocalAfterPublic.state.agreementPublicPem === 'string' &&
      isValidX25519KeyPair(authoritativeLocalAfterPublic.state.agreementPublicPem, params.localAgreementPrivatePem)
    );

  // Unseal sensitive authority entries addressed to `localNodeId` under `AUTHORITY_SEAL_CONTEXT`
  const unsealedSensitiveEntries: AuthorityEntry[] = [];
  if (
    !localAgreementSupersededOrRevoked &&
    params.delta.sealedEntries &&
    Object.prototype.hasOwnProperty.call(params.delta.sealedEntries, params.localNodeId)
  ) {
    const sealedEnvelope = params.delta.sealedEntries[params.localNodeId];
    if (!isWrappedKeyEnvelope(sealedEnvelope)) {
      return { ok: false, doc: params.doc, reason: 'Malformed sealedEntries envelope in authority delta' };
    }
    let openedText: string;
    try {
      openedText = openSealedEnvelope(
        params.localAgreementPrivatePem,
        sealedEnvelope,
        AUTHORITY_SEAL_CONTEXT,
      ).toString('utf8');
    } catch {
      return {
        ok: false,
        doc: params.doc,
        reason: 'Failed to unseal sensitive authority entries addressed to local node',
      };
    }
    let parsedSensitive: unknown;
    try {
      parsedSensitive = JSON.parse(openedText);
    } catch {
      return { ok: false, doc: params.doc, reason: 'Malformed JSON in sealed authority entries' };
    }
    if (!Array.isArray(parsedSensitive)) {
      return { ok: false, doc: params.doc, reason: 'Sealed authority entries payload must be an array' };
    }
    for (const entry of parsedSensitive) {
      if (!isValidAuthorityEntry(entry)) {
        return { ok: false, doc: params.doc, reason: 'Malformed entry in sealed authority delta' };
      }
      if (!SENSITIVE_AUTHORITY_KINDS.has(entry.kind)) {
        return {
          ok: false,
          doc: params.doc,
          reason: 'Structural authority entry kind is not allowed in sealedEntries',
        };
      }
      unsealedSensitiveEntries.push(entry);
    }
  }

  const allIncomingEntries: readonly AuthorityEntry[] =
    unsealedSensitiveEntries.length > 0
      ? [...params.delta.entries, ...unsealedSensitiveEntries]
      : params.delta.entries;

  const rollbackViolations = detectAuthorityRollbacks(params.doc, allIncomingEntries);
  if (params.rejectRollback && rollbackViolations.length > 0) {
    return {
      ok: false,
      doc: params.doc,
      rollbackViolations,
      reason: `Authority rollback rejected (${rollbackViolations[0]!.reason} on ${rollbackViolations[0]!.key})`,
    };
  }
  const previouslyRevokedMembers = new Set(
    Object.values(params.doc.entries)
      .filter((e) => e.kind === 'member' && isEffectivelyRevoked(params.doc, 'member', e.id))
      .map((e) => e.id),
  );
  const merged = mergeEntryListIntoDocument(params.doc, allIncomingEntries);
  const newlyRevokedMembers = Object.values(merged.entries)
    .filter((e) => e.kind === 'member' && isEffectivelyRevoked(merged, 'member', e.id) && !previouslyRevokedMembers.has(e.id))
    .map((e) => e.id);

  const localSlotsAfterMerge = memberEntriesForNode(merged, params.localNodeId);
  const authoritativeLocalAfterMerge = selectAuthoritativeMemberSlot(merged, params.localNodeId);
  const localAgreementSupersededOrRevokedAfterMerge =
    localSlotsAfterMerge.length > 0 &&
    !(
      authoritativeLocalAfterMerge !== null &&
      typeof authoritativeLocalAfterMerge.state.agreementPublicPem === 'string' &&
      isValidX25519KeyPair(authoritativeLocalAfterMerge.state.agreementPublicPem, params.localAgreementPrivatePem)
    );

  let unsealedKeyEpoch: SealedKeyEpochMaterial | undefined;
  if (
    !localAgreementSupersededOrRevoked &&
    !localAgreementSupersededOrRevokedAfterMerge &&
    params.delta.sealedKeyEpochs &&
    Object.prototype.hasOwnProperty.call(params.delta.sealedKeyEpochs, params.localNodeId)
  ) {
    const sealed = params.delta.sealedKeyEpochs[params.localNodeId];
    if (!isWrappedKeyEnvelope(sealed)) {
      return { ok: false, doc: params.doc, reason: 'Malformed sealedKeyEpochs envelope in authority delta' };
    }
    let pt: string;
    try {
      pt = openSealedEnvelope(params.localAgreementPrivatePem, sealed, AUTHORITY_KEY_EPOCH_CONTEXT).toString('utf8');
    } catch {
      return { ok: false, doc: params.doc, reason: 'Failed to unseal key epoch addressed to local node' };
    }
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(pt);
    } catch {
      return { ok: false, doc: params.doc, reason: 'Malformed JSON in sealed key epoch payload' };
    }
    if (!isPlainRecord(parsedRaw)) {
      return { ok: false, doc: params.doc, reason: 'Malformed sealed key epoch payload' };
    }
    for (const key of Object.getOwnPropertyNames(parsedRaw)) {
      if (!ALLOWED_SEALED_KEY_EPOCH_KEYS.has(key)) {
        return { ok: false, doc: params.doc, reason: `Unexpected property "${key}" in sealed key epoch payload` };
      }
    }
    if (
      typeof parsedRaw.gen !== 'number' ||
      !Number.isSafeInteger(parsedRaw.gen) ||
      parsedRaw.gen < 1 ||
      !isValidSymmetricGroupKey(parsedRaw.keyBase64Url)
    ) {
      return { ok: false, doc: params.doc, reason: 'Invalid gen or keyBase64Url in sealed key epoch payload' };
    }
    if (
      parsedRaw.joinVerifier !== undefined &&
      (typeof parsedRaw.joinVerifier !== 'string' || parsedRaw.joinVerifier.length === 0)
    ) {
      return { ok: false, doc: params.doc, reason: 'Invalid joinVerifier in sealed key epoch payload' };
    }
    unsealedKeyEpoch = {
      gen: parsedRaw.gen,
      keyBase64Url: parsedRaw.keyBase64Url,
      ...(typeof parsedRaw.joinVerifier === 'string' ? { joinVerifier: parsedRaw.joinVerifier } : {}),
    };
  }

  return {
    ok: true,
    doc: merged,
    ...(unsealedKeyEpoch ? { unsealedKeyEpoch } : {}),
    ...(newlyRevokedMembers.length > 0 ? { newlyRevokedMembers } : {}),
    ...(rollbackViolations.length > 0 ? { rollbackViolations } : {}),
  };
}
