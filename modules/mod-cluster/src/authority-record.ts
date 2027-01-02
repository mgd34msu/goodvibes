import { createHash } from 'node:crypto';
import {
  decryptGroupPayload,
  encryptGroupPayload,
  generateSymmetricGroupKey,
  isValidEd25519PublicPem,
  isValidSymmetricGroupKey,
  isValidX25519KeyPair,
  isValidX25519PublicPem,
  isWrappedKeyEnvelope,
  openSealedEnvelope,
  sameEd25519PublicKey,
  sameX25519PublicKey,
  sealForMember,
  signWithIdentity,
  verifyWithIdentity,
  type EncryptedGroupPayload,
  type NodePublicKeys,
  type WrappedKeyEnvelope,
} from './group-crypto.ts';
import { canonicalJson } from './protocol-envelope.ts';

/**
 * 13-Kind Order-Free CRDT Authority Record + Ed25519 Identity-Class Sync.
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
  return PROTOTYPE_KEYS.has(value.trim().toLowerCase());
}

function isValidAuthorityActorId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 256 &&
    value === trimmed &&
    trimmed !== '*' &&
    !trimmed.includes('@') &&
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
  'createdAt',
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
  'sealedEntriesCiphertext',
  'sealedKeyEpochs',
  'issuedAt',
  'compactionHorizonMs',
  'signature',
]);

const ALLOWED_ENCRYPTED_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'v',
  'ivBase64Url',
  'tagBase64Url',
  'ciphertextBase64Url',
]);

export const MAX_AUTHORITY_ENTRY_STATE_BYTES = 16 * 1024;
export const MAX_AUTHORITY_ENTRY_STATE_DEPTH = 16;
export const MAX_AUTHORITY_PARENT_KEYS = 8;
export const MAX_AUTHORITY_PARENT_KEY_LENGTH = 300;
export const MAX_AUTHORITY_REVOCATION_REASON_LENGTH = 512;
export const MAX_AUTHORITY_REMOVED_UNDER_LENGTH = 128;
export const MAX_AUTHORITY_CLOCK_SKEW_MS = 5 * 60_000;
export const DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function extractAuthorityParentKind(parentKey: string): AuthorityKind | null {
  const sep = parentKey.indexOf(':');
  if (sep <= 0) return null;
  const kind = parentKey.slice(0, sep);
  return AUTHORITY_KIND_SET.has(kind) ? (kind as AuthorityKind) : null;
}

function isValidAuthorityParentKey(
  value: unknown,
  selfKey?: string,
  childKind?: AuthorityKind,
): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    value !== trimmed ||
    trimmed.length > MAX_AUTHORITY_PARENT_KEY_LENGTH
  ) {
    return false;
  }
  const sep = trimmed.indexOf(':');
  if (sep <= 0 || sep === trimmed.length - 1) return false;
  const parentKind = trimmed.slice(0, sep);
  const parentId = trimmed.slice(sep + 1);
  if (!AUTHORITY_KIND_SET.has(parentKind)) return false;
  if (
    childKind !== undefined &&
    NON_COMPACTABLE_AUTHORITY_KINDS.has(childKind) &&
    !NON_COMPACTABLE_AUTHORITY_KINDS.has(parentKind as AuthorityKind)
  ) {
    return false;
  }
  if (
    parentId.trim().length === 0 ||
    parentId !== parentId.trim() ||
    parentId.length > 256 ||
    PROTOTYPE_KEYS.has(parentId) ||
    PROTOTYPE_KEYS.has(parentId.toLowerCase())
  ) {
    return false;
  }
  if (selfKey !== undefined && trimmed === selfKey) return false;
  return true;
}

/**
 * Verify that an authority entry `state` object stays within both `MAX_AUTHORITY_ENTRY_STATE_DEPTH`
 * (preventing recursive `canonicalJson` / JSON serialization stack overflow) and
 * `MAX_AUTHORITY_ENTRY_STATE_BYTES` (preventing authority sync wedge).
 */
export function isBoundedAuthorityState(state: Record<string, unknown>): boolean {
  const seen = new Set<object>();
  const checkDepth = (node: unknown, depth: number): boolean => {
    if (depth > MAX_AUTHORITY_ENTRY_STATE_DEPTH) return false;
    if (node === null || typeof node !== 'object') return true;
    if (seen.has(node)) return false;
    seen.add(node);
    try {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          if (!checkDepth(node[i], depth + 1)) return false;
        }
        return true;
      }
      const rec = node as Record<string, unknown>;
      for (const k of Object.keys(rec)) {
        if (!checkDepth(rec[k], depth + 1)) return false;
      }
      return true;
    } finally {
      seen.delete(node);
    }
  };
  if (!checkDepth(state, 0)) return false;
  try {
    const serialized = JSON.stringify(state);
    if (typeof serialized !== 'string') return false;
    return Buffer.byteLength(serialized, 'utf8') <= MAX_AUTHORITY_ENTRY_STATE_BYTES;
  } catch {
    return false;
  }
}

function isValidEncryptedPayload(value: unknown): value is EncryptedGroupPayload {
  if (!isPlainRecord(value)) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (!ALLOWED_ENCRYPTED_PAYLOAD_KEYS.has(key)) return false;
  }
  return (
    value.v === 1 &&
    typeof value.ivBase64Url === 'string' &&
    value.ivBase64Url.length > 0 &&
    typeof value.tagBase64Url === 'string' &&
    value.tagBase64Url.length > 0 &&
    typeof value.ciphertextBase64Url === 'string'
  );
}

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
  if (
    value.createdAt !== undefined &&
    (typeof value.createdAt !== 'number' ||
      !Number.isSafeInteger(value.createdAt) ||
      value.createdAt < 0)
  ) {
    return false;
  }
  if (!isValidAuthorityActorId(value.origin)) {
    return false;
  }
  const selfKey = `${value.kind}:${value.id}`;
  if (
    (value.kind === 'group' || value.kind === 'key-epoch' || value.kind === 'member') &&
    (value.parentKey !== undefined || value.parentKeys !== undefined)
  ) {
    return false;
  }
  const entryKind = value.kind as AuthorityKind;
  const uniqueParents = new Set<string>();
  if (value.parentKey !== undefined) {
    if (!isValidAuthorityParentKey(value.parentKey, selfKey, entryKind)) {
      return false;
    }
    uniqueParents.add(value.parentKey);
  }
  if (value.parentKeys !== undefined) {
    if (!Array.isArray(value.parentKeys) || value.parentKeys.length > MAX_AUTHORITY_PARENT_KEYS) return false;
    for (const pk of value.parentKeys) {
      if (!isValidAuthorityParentKey(pk, selfKey, entryKind)) return false;
      uniqueParents.add(pk);
    }
  }
  if (uniqueParents.size > MAX_AUTHORITY_PARENT_KEYS) return false;
  if (!isPlainRecord(value.state)) return false;
  if (!isBoundedAuthorityState(value.state)) return false;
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
    const atIdx = value.id.indexOf('@');
    const logicalFromId = atIdx === -1 ? value.id : value.id.slice(0, atIdx);
    const suffix = atIdx === -1 ? null : value.id.slice(atIdx + 1);
    if (
      trimmedId.length === 0 ||
      value.id !== trimmedId ||
      logicalFromId.length === 0 ||
      logicalFromId !== logicalFromId.trim() ||
      logicalFromId === '*' ||
      logicalFromId.includes('@') ||
      PROTOTYPE_KEYS.has(logicalFromId) ||
      PROTOTYPE_KEYS.has(logicalFromId.toLowerCase()) ||
      (suffix !== null && (suffix.length === 0 || suffix !== suffix.trim() || suffix.includes('@')))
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
        trimmedStateNodeId.includes('@') ||
        PROTOTYPE_KEYS.has(trimmedStateNodeId) ||
        PROTOTYPE_KEYS.has(trimmedStateNodeId.toLowerCase()) ||
        trimmedStateNodeId !== logicalFromId
      ) {
        return false;
      }
    }
    const logicalId = resolveLogicalMemberNodeId(value.id, value.state);
    const trimmedLogicalId = logicalId.trim();
    if (
      trimmedLogicalId.length === 0 ||
      logicalId !== trimmedLogicalId ||
      logicalId !== logicalFromId ||
      trimmedLogicalId === '*' ||
      trimmedLogicalId.includes('@') ||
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
    if (
      typeof value.revoked.reason !== 'string' ||
      value.revoked.reason.length > MAX_AUTHORITY_REVOCATION_REASON_LENGTH
    ) {
      return false;
    }
    if (
      typeof value.revoked.at !== 'number' ||
      !Number.isSafeInteger(value.revoked.at) ||
      value.revoked.at < 0
    ) {
      return false;
    }
    if (
      value.revoked.removedUnder !== undefined &&
      (typeof value.revoked.removedUnder !== 'string' ||
        value.revoked.removedUnder.length > MAX_AUTHORITY_REMOVED_UNDER_LENGTH)
    ) {
      return false;
    }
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
  const atIdx = id.indexOf('@');
  const logicalFromId = atIdx > 0 ? id.slice(0, atIdx) : id;
  if (
    typeof state.nodeId === 'string' &&
    state.nodeId.length > 0 &&
    !state.nodeId.includes('@') &&
    state.nodeId === logicalFromId
  ) {
    return state.nodeId;
  }
  return logicalFromId;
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
 * Deterministic purely logical priority ordering across multiple `member` slots belonging to the same logical `nodeId`:
 * 1. Active (non-effectively-revoked) slots strictly beat revoked slots.
 * 2. Higher `revision` wins.
 * 3. Lexicographically greater `origin` wins.
 * 4. Lexicographically greater slot `id` wins.
 * Wall-clock `state.updatedAt` is NEVER used for conflict resolution.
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
      if (!sameEd25519PublicKey(winningSlot.state.identityPublicPem, expectedPublicKeys.identityPublicPem)) {
        return false;
      }
    }
    if (Object.prototype.hasOwnProperty.call(expectedPublicKeys, 'agreementPublicPem')) {
      if (!sameX25519PublicKey(winningSlot.state.agreementPublicPem, expectedPublicKeys.agreementPublicPem)) {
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
  readonly createdAt?: number | undefined; // immutable creation wall-clock ms (earliest-wins across merges) for compaction horizon enforcement
  readonly parentKey?: string | undefined; // canonical primary `${parentKind}:${parentId}` for cascade checks
  readonly parentKeys?: readonly string[] | undefined; // grow-only union of all bound parent keys when >1 distinct parents exist
  readonly state: Record<string, unknown>;
  readonly revoked?: AuthorityRevocation | undefined;
}

/** The same for a machine to which it is only `at`, and which believes nothing that comes from later than that. */
export function notAfter(entry: AuthorityEntry, at: number): AuthorityEntry {
  return {
    ...entry,
    ...(entry.createdAt === undefined ? {} : { createdAt: Math.min(entry.createdAt, at) }),
    ...(entry.revoked === undefined ? {} : { revoked: { ...entry.revoked, at: Math.min(entry.revoked.at, at) } }),
  };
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
    ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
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

/** What of a group is changed by itself: on one machine its name, on another its join key. */
const GROUP_PARTS = ['name', 'joinKeyFingerprint'] as const;
type GroupPart = (typeof GROUP_PARTS)[number];

/** One of them with the change it comes from. */
interface PartOfGroup {
  readonly value: unknown;
  readonly revision: number;
  readonly origin: string;
}

/** In `state.since` stands which change an earlier one comes from. What isn't there came with the entry itself. */
function partOfGroup(entry: AuthorityEntry, part: GroupPart): PartOfGroup {
  const value = entry.state[part];
  const since = isPlainRecord(entry.state.since) ? entry.state.since[part] : undefined;
  if (Array.isArray(since)) {
    const [revision, origin] = since as readonly unknown[];
    if (Number.isSafeInteger(revision) && Number(revision) <= entry.revision && isValidAuthorityActorId(origin)) {
      return { value, revision: Number(revision), origin };
    }
  }
  return { value, revision: entry.revision, origin: entry.origin };
}

function comparePartsOfGroup(a: PartOfGroup, b: PartOfGroup): number {
  if (a.revision !== b.revision) return a.revision > b.revision ? 1 : -1;
  if (a.origin !== b.origin) return a.origin > b.origin ? 1 : -1;
  const aValue = canonicalJson(a.value ?? null);
  const bValue = canonicalJson(b.value ?? null);
  return aValue === bValue ? 0 : aValue > bValue ? 1 : -1;
}

/** `state` with these parts, each with the change it comes from unless that is the entry itself. */
function withPartsOfGroup(
  state: Record<string, unknown>,
  parts: Readonly<Record<GroupPart, PartOfGroup>>,
  entry: Pick<AuthorityEntry, 'revision' | 'origin'>,
): Record<string, unknown> {
  const { since: _since, ...next } = state;
  const since: Record<string, unknown> = {};
  for (const part of GROUP_PARTS) {
    const { value, revision, origin } = parts[part];
    if (value === undefined) delete next[part];
    else next[part] = value;
    if (revision !== entry.revision || origin !== entry.origin) since[part] = [revision, origin];
  }
  return Object.keys(since).length > 0 ? { ...next, since } : next;
}

/** What is the same as before keeps the change it comes from. */
function changedStateOfGroup(
  before: AuthorityEntry,
  state: Record<string, unknown>,
  issued: Pick<AuthorityEntry, 'revision' | 'origin'>,
): Record<string, unknown> {
  const partNow = (part: GroupPart): PartOfGroup => {
    const earlier = partOfGroup(before, part);
    return state[part] === earlier.value ? earlier : { value: state[part], ...issued };
  };
  return withPartsOfGroup(state, { name: partNow('name'), joinKeyFingerprint: partNow('joinKeyFingerprint') }, issued);
}

/**
 * The later entry of a group, with what was changed later in the other one. When that makes something new of it, the
 * revision goes up, so that every machine takes it, also one with a version that knows nothing of the parts.
 */
function mergeGroupEntries(later: AuthorityEntry, earlier: AuthorityEntry): AuthorityEntry {
  const laterPart = (part: GroupPart): PartOfGroup => {
    const [one, other] = [partOfGroup(later, part), partOfGroup(earlier, part)];
    return comparePartsOfGroup(one, other) >= 0 ? one : other;
  };
  const parts = { name: laterPart('name'), joinKeyFingerprint: laterPart('joinKeyFingerprint') };
  if (GROUP_PARTS.every((part) => comparePartsOfGroup(parts[part], partOfGroup(later, part)) === 0)) return later;
  const revision = Math.max(later.revision, Math.min(later.revision + 1, Number.MAX_SAFE_INTEGER - 1));
  return { ...later, revision, state: withPartsOfGroup(later.state, parts, { revision, origin: later.origin }) };
}

/**
 * Pure CRDT single-entry merge (strictly commutative, associative, and idempotent; for a group that is true of what it
 * says, while its revision may go up once more):
 * 1. Version/state winner is selected strictly by `(directRevoked > active, higher revision, lexicographic origin)` —
 *    a lower revision can NEVER roll back state or revision. The name and the join key of a group count each for itself.
 * 2. Parent bindings merge as a grow-only union set (`parentKey = mergedParents[0]`,
 *    `parentKeys = mergedParents.length > 1 ? mergedParents : undefined`), so cascade revocation
 *    is ALWAYS preserved regardless of merge order or re-parenting attempts.
 */
export function mergeAuthorityEntry(a: AuthorityEntry, b: AuthorityEntry): AuthorityEntry {
  if (a.kind !== b.kind || a.id !== b.id) {
    throw new Error(`Cannot merge distinct authority entries ${a.kind}:${a.id} vs ${b.kind}:${b.id}`);
  }
  const [later, earlier] = compareEntryVersion(a, b) >= 0 ? [a, b] : [b, a];
  const winner = later.kind === 'group' && !later.revoked ? mergeGroupEntries(later, earlier) : later;
  const mergedCreatedAt =
    a.createdAt !== undefined && b.createdAt !== undefined
      ? Math.min(a.createdAt, b.createdAt)
      : (a.createdAt ?? b.createdAt);
  const winnerWithCreatedAt: AuthorityEntry =
    winner.createdAt === mergedCreatedAt
      ? winner
      : {
          kind: winner.kind,
          id: winner.id,
          revision: winner.revision,
          origin: winner.origin,
          ...(mergedCreatedAt !== undefined ? { createdAt: mergedCreatedAt } : {}),
          ...(winner.parentKey !== undefined ? { parentKey: winner.parentKey } : {}),
          ...(winner.parentKeys !== undefined ? { parentKeys: winner.parentKeys } : {}),
          state: winner.state,
          ...(winner.revoked !== undefined ? { revoked: winner.revoked } : {}),
        };
  const mergedSet = new Set<string>(collectEntryParentKeys(a));
  for (const pk of collectEntryParentKeys(b)) {
    mergedSet.add(pk);
  }
  const mergedParents = [...mergedSet].sort();
  return applyCanonicalParents(winnerWithCreatedAt, mergedParents);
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
    readonly createdAt?: number | undefined;
    readonly parentKey?: string | undefined;
    readonly state: Record<string, unknown>;
  },
): AuthorityDocument {
  const key = authorityEntryKey(input.kind, input.id);
  const existing = Object.prototype.hasOwnProperty.call(doc.entries, key) ? doc.entries[key] : undefined;
  if (existing && isEffectivelyRevoked(doc, input.kind, input.id)) {
    throw new Error(`Authority entry "${key}" is terminally revoked and cannot be re-issued`);
  }
  if (input.parentKey !== undefined) {
    if (input.kind === 'group' || input.kind === 'key-epoch' || input.kind === 'member') {
      throw new Error(`Authority entry "${key}" of kind "${input.kind}" cannot have a parentKey`);
    }
    if (input.parentKey.length === 0) {
      throw new Error(`Authority entry "${key}" parentKey cannot be empty`);
    }
    if (!isValidAuthorityParentKey(input.parentKey, key, input.kind)) {
      throw new Error(`Authority entry "${key}" has invalid parentKey "${input.parentKey}"`);
    }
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
  const resolvedCreatedAt =
    existing?.createdAt !== undefined
      ? existing.createdAt
      : input.createdAt !== undefined && Number.isSafeInteger(input.createdAt) && input.createdAt >= 0
        ? input.createdAt
        : undefined;
  const issued = { revision: (existing?.revision ?? 0) + 1, origin: input.origin };
  const next: AuthorityEntry = {
    kind: input.kind,
    id: input.id,
    ...issued,
    ...(resolvedCreatedAt !== undefined ? { createdAt: resolvedCreatedAt } : {}),
    ...(nextParentKey !== undefined ? { parentKey: nextParentKey } : {}),
    ...(nextParentKeys !== undefined ? { parentKeys: nextParentKeys } : {}),
    state: input.kind === 'group' && existing ? changedStateOfGroup(existing, input.state, issued) : input.state,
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
  const resolvedCreatedAt =
    existing?.createdAt !== undefined
      ? existing.createdAt
      : Number.isSafeInteger(input.at) && input.at >= 0
        ? input.at
        : undefined;
  const next: AuthorityEntry = {
    kind: input.kind,
    id: input.id,
    revision: nextRevision,
    origin: input.origin,
    ...(resolvedCreatedAt !== undefined ? { createdAt: resolvedCreatedAt } : {}),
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
 * Authority kinds whose revocation tombstones MUST be retained indefinitely so historical delta
 * replays can never resurrect revoked credentials, grants, identities, routing, or membership slots.
 */
export const NON_COMPACTABLE_AUTHORITY_KINDS: ReadonlySet<AuthorityKind> = new Set<AuthorityKind>([
  'member',
  'key-epoch',
  'group',
  'device-token',
  'user',
  'peer-token',
  'device-grant',
  'passkey',
  'relay-route',
  'push-endpoint',
]);

/**
 * Compact old revoked tombstones while preserving:
 * - all active (non-revoked) entries,
 * - all structural and security-bearing credential/grant/routing tombstones (`NON_COMPACTABLE_AUTHORITY_KINDS`), and
 * - all revoked ancestors transitively referenced via `collectEntryParentKeys` from any non-revoked entry
 *   so cascade-revoked children can never be resurrected.
 */
export function compactAuthorityWithStats(
  doc: AuthorityDocument,
  retentionMs: number,
  nowMs: number,
  options?: {
    readonly observedRevokedAtMs?: ReadonlyMap<string, number> | undefined;
    readonly skewMarginMs?: number | undefined;
  },
): {
  readonly doc: AuthorityDocument;
  readonly compactedCount: number;
  readonly maxCompactedRevokedAt: number;
  readonly maxCompactedObservedAt: number;
  readonly recommendedHorizonMs: number;
} {
  if (!Number.isFinite(retentionMs) || retentionMs < 0 || !Number.isFinite(nowMs)) {
    return {
      doc,
      compactedCount: 0,
      maxCompactedRevokedAt: 0,
      maxCompactedObservedAt: 0,
      recommendedHorizonMs: 0,
    };
  }
  const skewMarginMs =
    options?.skewMarginMs !== undefined && Number.isFinite(options.skewMarginMs) && options.skewMarginMs >= 0
      ? Math.floor(options.skewMarginMs)
      : MAX_AUTHORITY_CLOCK_SKEW_MS;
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

  const observedMap = options?.observedRevokedAtMs;
  const kept: Record<string, AuthorityEntry> = {};
  let compactedCount = 0;
  let maxCompactedRevokedAt = 0;
  let maxCompactedObservedAt = 0;
  let maxCompactedCreatedAt = 0;
  for (const [key, entry] of Object.entries(doc.entries)) {
    if (
      entry.revoked &&
      !NON_COMPACTABLE_AUTHORITY_KINDS.has(entry.kind) &&
      !referencedAncestors.has(key) &&
      Number.isSafeInteger(entry.revoked.at) &&
      entry.revoked.at >= 0 &&
      nowMs - entry.revoked.at > retentionMs
    ) {
      const observedAt = observedMap?.get(key);
      if (
        observedMap !== undefined &&
        (observedAt === undefined ||
          !Number.isSafeInteger(observedAt) ||
          observedAt < 0 ||
          nowMs - observedAt <= retentionMs)
      ) {
        kept[key] = entry;
        continue;
      }
      compactedCount += 1;
      if (entry.revoked.at > maxCompactedRevokedAt) {
        maxCompactedRevokedAt = entry.revoked.at;
      }
      if (observedAt !== undefined && observedAt > maxCompactedObservedAt) {
        maxCompactedObservedAt = observedAt;
      }
      if (entry.createdAt !== undefined && entry.createdAt > maxCompactedCreatedAt) {
        maxCompactedCreatedAt = entry.createdAt;
      }
      continue;
    }
    kept[key] = entry;
  }
  const maxCompactedAt = Math.max(maxCompactedRevokedAt, maxCompactedObservedAt, maxCompactedCreatedAt);
  const recommendedHorizonMs =
    compactedCount > 0 ? Math.min(Number.MAX_SAFE_INTEGER - 1, maxCompactedAt + skewMarginMs) : 0;
  return {
    doc: { groupId: doc.groupId, entries: kept },
    compactedCount,
    maxCompactedRevokedAt,
    maxCompactedObservedAt,
    recommendedHorizonMs,
  };
}

export function compactAuthority(
  doc: AuthorityDocument,
  retentionMs: number,
  nowMs: number,
): AuthorityDocument {
  return compactAuthorityWithStats(doc, retentionMs, nowMs).doc;
}

export interface SignedAuthorityDelta {
  readonly groupId: string;
  readonly senderNodeId: string;
  readonly entries: readonly AuthorityEntry[];
  readonly sealedEntries?: Readonly<Record<string, WrappedKeyEnvelope>> | undefined;
  readonly sealedEntriesCiphertext?: EncryptedGroupPayload | undefined;
  readonly sealedKeyEpochs?: Readonly<Record<string, WrappedKeyEnvelope>> | undefined;
  readonly issuedAt?: number | undefined;
  readonly compactionHorizonMs?: number | undefined;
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
  readonly issuedAt?: number | undefined;
  readonly compactionHorizonMs?: number | undefined;
}): SignedAuthorityDelta {
  const hasActiveMembersList = params.activeMembers !== undefined;
  const hasActiveMembers = Boolean(params.activeMembers && params.activeMembers.length > 0);
  let clearEntries: readonly AuthorityEntry[] = params.entries;
  let sealedEntries: Record<string, WrappedKeyEnvelope> | undefined;
  let sealedEntriesCiphertext: EncryptedGroupPayload | undefined;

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
      // Envelope encryption: encrypt sensitive entries ONCE with a fresh 32-byte DEK,
      // then X25519-wrap ONLY the 32-byte DEK per active member (O(S + N) wire size).
      const dek = generateSymmetricGroupKey();
      const sensitivePayload = JSON.stringify(sensitiveEntries);
      sealedEntriesCiphertext = encryptGroupPayload({
        groupKeyBase64Url: dek,
        groupId: params.groupId,
        gen: 1,
        plaintext: sensitivePayload,
        aad: `${AUTHORITY_SEAL_CONTEXT}:${params.groupId}:${params.senderNodeId}`,
      });
      sealedEntries = {};
      const sealBindingAad = `${params.groupId}:${params.senderNodeId}`;
      for (const m of params.activeMembers!) {
        sealedEntries[m.nodeId] = sealForMember(
          m.agreementPublicPem,
          dek,
          AUTHORITY_SEAL_CONTEXT,
          sealBindingAad,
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
    const epochBindingAad = `${params.groupId}:${params.senderNodeId}`;
    for (const m of params.activeMembers!) {
      sealedKeyEpochs[m.nodeId] = sealForMember(
        m.agreementPublicPem,
        keyPayload,
        AUTHORITY_KEY_EPOCH_CONTEXT,
        epochBindingAad,
      );
    }
  }
  const unsigned = {
    groupId: params.groupId,
    senderNodeId: params.senderNodeId,
    entries: clearEntries,
    ...(sealedEntries ? { sealedEntries } : {}),
    ...(sealedEntriesCiphertext ? { sealedEntriesCiphertext } : {}),
    ...(sealedKeyEpochs ? { sealedKeyEpochs } : {}),
    ...(params.issuedAt !== undefined && Number.isSafeInteger(params.issuedAt) && params.issuedAt >= 0
      ? { issuedAt: params.issuedAt }
      : {}),
    ...(params.compactionHorizonMs !== undefined &&
    Number.isSafeInteger(params.compactionHorizonMs) &&
    params.compactionHorizonMs > 0
      ? { compactionHorizonMs: params.compactionHorizonMs }
      : {}),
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
  readonly localCompactionHorizonMs?: number | undefined;
  readonly nowMs?: number | undefined;
}): {
  readonly ok: boolean;
  readonly doc: AuthorityDocument;
  readonly unsealedKeyEpoch?: SealedKeyEpochMaterial | undefined;
  readonly newlyRevokedMembers?: readonly string[] | undefined;
  readonly rollbackViolations?: readonly AuthorityRollbackViolation[] | undefined;
  readonly skippedCompactedKeys?: readonly string[] | undefined;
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
  if (params.delta.sealedEntries !== undefined) {
    if (!isPlainRecord(params.delta.sealedEntries)) {
      return { ok: false, doc: params.doc, reason: 'Malformed sealedEntries in authority delta' };
    }
    if (params.delta.sealedEntriesCiphertext === undefined) {
      return {
        ok: false,
        doc: params.doc,
        reason: 'sealedEntries requires sealedEntriesCiphertext (legacy unbound sealedEntries rejected)',
      };
    }
  }
  if (params.delta.sealedEntriesCiphertext !== undefined) {
    if (!isValidEncryptedPayload(params.delta.sealedEntriesCiphertext)) {
      return { ok: false, doc: params.doc, reason: 'Malformed sealedEntriesCiphertext in authority delta' };
    }
    if (!params.delta.sealedEntries) {
      return { ok: false, doc: params.doc, reason: 'sealedEntriesCiphertext requires sealedEntries key envelopes' };
    }
  }
  if (params.delta.sealedKeyEpochs !== undefined && !isPlainRecord(params.delta.sealedKeyEpochs)) {
    return { ok: false, doc: params.doc, reason: 'Malformed sealedKeyEpochs in authority delta' };
  }
  if (
    params.delta.issuedAt !== undefined &&
    (typeof params.delta.issuedAt !== 'number' ||
      !Number.isSafeInteger(params.delta.issuedAt) ||
      params.delta.issuedAt < 0 ||
      params.delta.issuedAt >= Number.MAX_SAFE_INTEGER - MAX_AUTHORITY_CLOCK_SKEW_MS)
  ) {
    return { ok: false, doc: params.doc, reason: 'Malformed or out-of-bounds issuedAt in authority delta' };
  }
  if (
    params.nowMs !== undefined &&
    Number.isFinite(params.nowMs) &&
    params.delta.issuedAt !== undefined &&
    params.delta.issuedAt > params.nowMs + MAX_AUTHORITY_CLOCK_SKEW_MS
  ) {
    return {
      ok: false,
      doc: params.doc,
      reason: 'Authority delta issuedAt exceeds allowed future clock skew',
    };
  }
  if (
    params.delta.compactionHorizonMs !== undefined &&
    (typeof params.delta.compactionHorizonMs !== 'number' ||
      !Number.isSafeInteger(params.delta.compactionHorizonMs) ||
      params.delta.compactionHorizonMs < 0)
  ) {
    return { ok: false, doc: params.doc, reason: 'Malformed compactionHorizonMs in authority delta' };
  }
  if (params.delta.groupId !== params.doc.groupId) {
    return { ok: false, doc: params.doc, reason: 'Authority delta groupId mismatch' };
  }
  const seenPublicKeys = new Set<string>();
  for (const entry of params.delta.entries) {
    if (!isValidAuthorityEntry(entry)) {
      return { ok: false, doc: params.doc, reason: 'Malformed entry in authority delta' };
    }
    const entryKey = authorityEntryKey(entry.kind, entry.id);
    if (seenPublicKeys.has(entryKey)) {
      return {
        ok: false,
        doc: params.doc,
        reason: `Duplicate authority entry key "${entryKey}" in authority delta`,
      };
    }
    seenPublicKeys.add(entryKey);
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
      sameEd25519PublicKey(authoritativeSenderSlot.state.identityPublicPem, params.senderKeys.identityPublicPem) &&
      sameX25519PublicKey(authoritativeSenderSlot.state.agreementPublicPem, params.senderKeys.agreementPublicPem);
    if (!keysMatch) {
      return {
        ok: false,
        doc: params.doc,
        reason: `Sender public keys do not match authoritative active member slot for "${params.delta.senderNodeId}"`,
      };
    }
  }
  const { signature, ...unsigned } = params.delta;
  let canonicalUnsigned: string;
  try {
    canonicalUnsigned = canonicalJson(unsigned);
  } catch {
    return { ok: false, doc: params.doc, reason: 'Authority delta could not be canonicalized within nesting bounds' };
  }
  if (!verifyWithIdentity(params.senderKeys.identityPublicPem, canonicalUnsigned, signature)) {
    return { ok: false, doc: params.doc, reason: 'Invalid Ed25519 signature on authority delta' };
  }
  if (
    typeof params.localCompactionHorizonMs === 'number' &&
    Number.isSafeInteger(params.localCompactionHorizonMs) &&
    params.localCompactionHorizonMs > 0
  ) {
    if (
      params.delta.issuedAt === undefined ||
      params.delta.issuedAt <= params.localCompactionHorizonMs
    ) {
      return {
        ok: false,
        doc: params.doc,
        reason: 'Authority delta predates local compaction horizon',
      };
    }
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
  const deltaSealBindingAad = `${params.delta.groupId}:${params.delta.senderNodeId}`;
  const unsealedSensitiveEntries: AuthorityEntry[] = [];
  if (
    !localAgreementSupersededOrRevoked &&
    params.delta.sealedEntries &&
    params.delta.sealedEntriesCiphertext &&
    Object.prototype.hasOwnProperty.call(params.delta.sealedEntries, params.localNodeId)
  ) {
    const sealedEnvelope = params.delta.sealedEntries[params.localNodeId];
    if (!isWrappedKeyEnvelope(sealedEnvelope)) {
      return { ok: false, doc: params.doc, reason: 'Malformed sealedEntries envelope in authority delta' };
    }
    let openedText: string;
    try {
      const openedRaw = openSealedEnvelope(
        params.localAgreementPrivatePem,
        sealedEnvelope,
        AUTHORITY_SEAL_CONTEXT,
        deltaSealBindingAad,
      ).toString('utf8');
      if (!isValidSymmetricGroupKey(openedRaw)) {
        return {
          ok: false,
          doc: params.doc,
          reason: 'Invalid DEK in sealedEntries envelope',
        };
      }
      openedText = decryptGroupPayload({
        groupKeyBase64Url: openedRaw,
        groupId: params.delta.groupId,
        gen: 1,
        encrypted: params.delta.sealedEntriesCiphertext,
        aad: `${AUTHORITY_SEAL_CONTEXT}:${params.delta.groupId}:${params.delta.senderNodeId}`,
      }).toString('utf8');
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

  const hasLocalHorizon =
    typeof params.localCompactionHorizonMs === 'number' &&
    Number.isSafeInteger(params.localCompactionHorizonMs) &&
    params.localCompactionHorizonMs > 0;
  const seenIncomingKeys = new Set<string>();
  const keptIncomingByKey = new Map<string, AuthorityEntry>();
  const tentativelySkippedByKey = new Map<string, AuthorityEntry>();
  for (const incoming of allIncomingEntries) {
    const key = authorityEntryKey(incoming.kind, incoming.id);
    if (seenIncomingKeys.has(key)) {
      return {
        ok: false,
        doc: params.doc,
        reason: `Duplicate authority entry key "${key}" in authority delta`,
      };
    }
    seenIncomingKeys.add(key);
    if (
      params.nowMs !== undefined &&
      Number.isFinite(params.nowMs) &&
      incoming.createdAt !== undefined &&
      incoming.createdAt > params.nowMs + MAX_AUTHORITY_CLOCK_SKEW_MS
    ) {
      return {
        ok: false,
        doc: params.doc,
        reason: `Authority entry "${incoming.kind}:${incoming.id}" createdAt exceeds allowed future clock skew`,
      };
    }
    if (
      params.nowMs !== undefined &&
      Number.isFinite(params.nowMs) &&
      incoming.revoked !== undefined &&
      incoming.revoked.at > params.nowMs + MAX_AUTHORITY_CLOCK_SKEW_MS
    ) {
      return {
        ok: false,
        doc: params.doc,
        reason: `Authority entry "${incoming.kind}:${incoming.id}" revocation timestamp exceeds allowed future clock skew`,
      };
    }
    const existing = Object.prototype.hasOwnProperty.call(params.doc.entries, key)
      ? params.doc.entries[key]
      : undefined;
    if (!existing) {
      if (hasLocalHorizon && !NON_COMPACTABLE_AUTHORITY_KINDS.has(incoming.kind)) {
        const horizon = params.localCompactionHorizonMs!;
        const predatesHorizon =
          incoming.revoked !== undefined
            ? incoming.revoked.at <= horizon
            : incoming.createdAt === undefined || incoming.createdAt <= horizon;
        if (predatesHorizon) {
          tentativelySkippedByKey.set(key, incoming);
          continue;
        }
      }
      keptIncomingByKey.set(key, incoming);
      continue;
    }
    const existingParents = collectEntryParentKeys(existing);
    const incomingParents = collectEntryParentKeys(incoming);
    const addsNewParent = incomingParents.some((p) => !existingParents.includes(p));
    if (addsNewParent) {
      if (existing.kind === 'member' || existing.kind === 'group' || existing.kind === 'key-epoch') {
        return {
          ok: false,
          doc: params.doc,
          reason: `Illegal parentKey injection on existing lifecycle authority entry "${key}"`,
        };
      }
      if (incoming.revision < existing.revision) {
        return {
          ok: false,
          doc: params.doc,
          reason: `Illegal parentKey injection from lower-revision authority entry "${key}"`,
        };
      }
      const unionCount = new Set([...existingParents, ...incomingParents]).size;
      if (unionCount > MAX_AUTHORITY_PARENT_KEYS) {
        return {
          ok: false,
          doc: params.doc,
          reason: `Merged parentKeys count for "${key}" exceeds MAX_AUTHORITY_PARENT_KEYS (${MAX_AUTHORITY_PARENT_KEYS})`,
        };
      }
    }
    keptIncomingByKey.set(key, incoming);
  }

  // Never skip incoming revoked tombstones (or cascade-revoked intermediate ancestors) that are
  // transitively referenced as ancestors of any non-revoked local or accepted incoming entry
  // (prevents cascade-revoked child resurrection across compaction horizons).
  if (hasLocalHorizon && tentativelySkippedByKey.size > 0) {
    const combinedLookup = (k: string): AuthorityEntry | undefined =>
      keptIncomingByKey.get(k) ??
      tentativelySkippedByKey.get(k) ??
      (Object.prototype.hasOwnProperty.call(params.doc.entries, k) ? params.doc.entries[k] : undefined);

    const isRevokedInCombined = (startKey: string): boolean => {
      const seen = new Set<string>();
      const q: string[] = [startKey];
      while (q.length > 0) {
        const cur = q.pop()!;
        if (seen.has(cur)) continue;
        seen.add(cur);
        const ent = combinedLookup(cur);
        if (!ent) continue;
        if (ent.revoked !== undefined) return true;
        for (const gp of collectEntryParentKeys(ent)) {
          if (!seen.has(gp)) q.push(gp);
        }
      }
      return false;
    };

    const visited = new Set<string>();
    const stack: string[] = [];
    for (const entry of Object.values(params.doc.entries)) {
      if (entry.revoked) continue;
      for (const pk of collectEntryParentKeys(entry)) {
        stack.push(pk);
      }
    }
    for (const entry of keptIncomingByKey.values()) {
      if (entry.revoked) continue;
      for (const pk of collectEntryParentKeys(entry)) {
        stack.push(pk);
      }
    }
    while (stack.length > 0) {
      const ancestorKey = stack.pop()!;
      if (visited.has(ancestorKey)) continue;
      visited.add(ancestorKey);
      const skipped = tentativelySkippedByKey.get(ancestorKey);
      if (skipped && (skipped.revoked !== undefined || isRevokedInCombined(ancestorKey))) {
        tentativelySkippedByKey.delete(ancestorKey);
        keptIncomingByKey.set(ancestorKey, skipped);
        for (const gp of collectEntryParentKeys(skipped)) {
          if (!visited.has(gp)) stack.push(gp);
        }
        continue;
      }
      const kept = keptIncomingByKey.get(ancestorKey);
      if (kept) {
        for (const gp of collectEntryParentKeys(kept)) {
          if (!visited.has(gp)) stack.push(gp);
        }
      }
      if (Object.prototype.hasOwnProperty.call(params.doc.entries, ancestorKey)) {
        const existingAnc = params.doc.entries[ancestorKey];
        if (existingAnc) {
          for (const gp of collectEntryParentKeys(existingAnc)) {
            if (!visited.has(gp)) stack.push(gp);
          }
        }
      }
    }
  }

  // Under a non-zero compaction horizon, fail closed if an accepted non-revoked incoming entry
  // references a compactable parent absent from both `params.doc` and the accepted incoming entries
  // (the parent could have been compacted away after revocation on this node).
  if (hasLocalHorizon) {
    for (const [key, entry] of keptIncomingByKey.entries()) {
      if (entry.revoked !== undefined) continue;
      const existingLocal = Object.prototype.hasOwnProperty.call(params.doc.entries, key)
        ? params.doc.entries[key]
        : undefined;
      if (existingLocal?.revoked !== undefined) continue;
      for (const parentKey of collectEntryParentKeys(entry)) {
        const parentKind = extractAuthorityParentKind(parentKey);
        if (parentKind === null || NON_COMPACTABLE_AUTHORITY_KINDS.has(parentKind)) continue;
        const inLocal = Object.prototype.hasOwnProperty.call(params.doc.entries, parentKey);
        const inIncoming = keptIncomingByKey.has(parentKey);
        if (!inLocal && !inIncoming) {
          return {
            ok: false,
            doc: params.doc,
            reason: `Authority entry "${key}" references missing compactable parent "${parentKey}" under active compaction horizon`,
          };
        }
      }
    }
  }

  const mergeableIncomingEntries: AuthorityEntry[] = [];
  const mergeableIncomingKeys = new Set<string>();
  const skippedCompactedKeys: string[] = [];
  for (const incoming of allIncomingEntries) {
    const key = authorityEntryKey(incoming.kind, incoming.id);
    if (keptIncomingByKey.has(key)) {
      mergeableIncomingEntries.push(incoming);
      mergeableIncomingKeys.add(key);
    } else if (tentativelySkippedByKey.has(key)) {
      skippedCompactedKeys.push(key);
    }
  }

  const rollbackViolations = detectAuthorityRollbacks(params.doc, mergeableIncomingEntries);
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
  const merged = mergeEntryListIntoDocument(params.doc, mergeableIncomingEntries);
  for (const key of mergeableIncomingKeys) {
    const mergedEntry = Object.prototype.hasOwnProperty.call(merged.entries, key)
      ? merged.entries[key]
      : undefined;
    if (!isValidAuthorityEntry(mergedEntry)) {
      return {
        ok: false,
        doc: params.doc,
        reason: `Merged authority entry "${key}" failed validation`,
      };
    }
  }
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
      pt = openSealedEnvelope(
        params.localAgreementPrivatePem,
        sealed,
        AUTHORITY_KEY_EPOCH_CONTEXT,
        deltaSealBindingAad,
      ).toString('utf8');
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
      (typeof parsedRaw.joinVerifier !== 'string' ||
        parsedRaw.joinVerifier.trim().length === 0 ||
        parsedRaw.joinVerifier !== parsedRaw.joinVerifier.trim())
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
    ...(skippedCompactedKeys.length > 0 ? { skippedCompactedKeys } : {}),
  };
}
