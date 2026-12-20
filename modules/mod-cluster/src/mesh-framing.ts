import { createHash } from 'node:crypto';
import { isPrototypeAuthorityKey } from './authority-record.ts';
import {
  ALLOWED_HELD_CONFIG_EDIT_KEYS,
  assertNoRawSecretInReplica,
  classifyConfigPath,
  normalizeConfigReplicaEntry,
  type ConfigReplicaEntry,
  type HeldConfigEdit,
} from './config-replication.ts';
import {
  isValidEd25519KeyPair,
  isValidGroupId,
  isValidSymmetricGroupKey,
  isValidX25519KeyPair,
} from './group-crypto.ts';
import { canonicalJson, type KeyEpochEntry } from './protocol-envelope.ts';
import {
  ALLOWED_KEY_EPOCH_ENTRY_KEYS,
  ALLOWED_NODE_KEY_BUNDLE_KEYS,
  ALLOWED_PERSISTED_GROUP_MATERIAL_KEYS,
  CANONICAL_KEY_EPOCH_ID_PATTERN,
  MAX_CANDIDATE_NODE_ID_LENGTH,
  type PersistedGroupMaterial,
} from './mesh-types.ts';

export function findUnexpectedOwnProperty(obj: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (!allowed.has(key)) {
      return key;
    }
  }
  return null;
}

export function validateMeshNodeId(raw: unknown, label: string): string {
  if (typeof raw !== 'string') {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} cannot be empty`);
  }
  if (raw !== trimmed) {
    throw new Error(`${label} must not have leading or trailing whitespace`);
  }
  if (raw.length > MAX_CANDIDATE_NODE_ID_LENGTH) {
    throw new Error(`${label} exceeds maximum length (${MAX_CANDIDATE_NODE_ID_LENGTH} characters)`);
  }
  if (raw === '*') {
    throw new Error(`${label} must not be reserved wildcard "*"`);
  }
  if (raw.startsWith('*@') || raw.includes('@')) {
    throw new Error(`${label} must not contain reserved "@" delimiter`);
  }
  if (isPrototypeAuthorityKey(raw)) {
    throw new Error(`${label} "${raw}" is a reserved prototype key`);
  }
  return raw;
}

export function isValidTransportPeerId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || raw !== trimmed) return false;
  if (raw.length > MAX_CANDIDATE_NODE_ID_LENGTH) return false;
  if (raw === '*' || raw.startsWith('*@') || raw.includes('@')) return false;
  if (isPrototypeAuthorityKey(raw)) return false;
  return true;
}

export function parseCanonicalKeyEpochId(id: string): number | null {
  if (!CANONICAL_KEY_EPOCH_ID_PATTERN.test(id)) return null;
  const parsed = Number(id);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

export function fingerprintJoinKey(verifier: string): string {
  return createHash('sha256').update(verifier).digest('hex').slice(0, 16);
}

export function digestAgreementPublicPem(agreementPublicPem: string): string {
  return createHash('sha256').update(agreementPublicPem, 'utf8').digest('base64url');
}

/** Deterministic, locale-independent UTF-16 code-unit string comparator. */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildRecipientAgreementKeyDigests(
  members: ReadonlyArray<{ readonly nodeId: string; readonly agreementPublicPem: string }>,
): Record<string, string> {
  const digests: Record<string, string> = {};
  const sorted = [...members].sort((a, b) => compareCodeUnits(a.nodeId, b.nodeId));
  for (const member of sorted) {
    if (isPrototypeAuthorityKey(member.nodeId)) continue;
    Object.defineProperty(digests, member.nodeId, {
      value: digestAgreementPublicPem(member.agreementPublicPem),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return digests;
}

/** Fixed-size SHA-256 commitment over the sorted set of revoked member slot IDs (O(1) key-epoch metadata). */
export function computeRevokedMembersDigest(revokedSlotIds: readonly string[]): string {
  const sortedUnique = [...new Set(revokedSlotIds)].sort();
  return createHash('sha256')
    .update('goodvibes-cluster-revoked-members-v1\0')
    .update(canonicalJson(sortedUnique))
    .digest('base64url');
}

/** Fixed-size SHA-256 commitment over a recipient agreement-key digest map (O(1) key-epoch metadata). */
export function computeAudienceDigestFromMap(digests: Readonly<Record<string, string>>): string {
  const pairs: Array<readonly [string, string]> = Object.entries(digests)
    .filter(([nodeId]) => !isPrototypeAuthorityKey(nodeId))
    .sort(([a], [b]) => compareCodeUnits(a, b));
  return createHash('sha256')
    .update('goodvibes-cluster-recipient-audience-v1\0')
    .update(canonicalJson(pairs))
    .digest('base64url');
}

/** Fixed-size SHA-256 commitment over active agreement members `(nodeId, sha256(agreementPublicPem))`. */
export function computeActiveAudienceDigest(
  members: ReadonlyArray<{ readonly nodeId: string; readonly agreementPublicPem: string }>,
): string {
  return computeAudienceDigestFromMap(buildRecipientAgreementKeyDigests(members));
}

export function parsePersistedGroupMaterial(raw: string): PersistedGroupMaterial | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (findUnexpectedOwnProperty(obj, ALLOWED_PERSISTED_GROUP_MATERIAL_KEYS) !== null) {
    return null;
  }
  if (
    !isValidGroupId(obj.groupId) ||
    typeof obj.groupName !== 'string' ||
    obj.groupName.trim().length === 0 ||
    obj.groupName !== obj.groupName.trim() ||
    typeof obj.joinKeyFingerprint !== 'string' ||
    obj.joinKeyFingerprint.trim().length === 0 ||
    obj.joinKeyFingerprint !== obj.joinKeyFingerprint.trim() ||
    typeof obj.joinVerifier !== 'string' ||
    obj.joinVerifier.trim().length === 0 ||
    obj.joinVerifier !== obj.joinVerifier.trim()
  ) {
    return null;
  }
  if (!obj.nodeKeys || typeof obj.nodeKeys !== 'object' || Array.isArray(obj.nodeKeys)) {
    return null;
  }
  const nk = obj.nodeKeys as Record<string, unknown>;
  if (findUnexpectedOwnProperty(nk, ALLOWED_NODE_KEY_BUNDLE_KEYS) !== null) {
    return null;
  }
  if (
    typeof nk.identityPublicPem !== 'string' ||
    typeof nk.identityPrivatePem !== 'string' ||
    typeof nk.agreementPublicPem !== 'string' ||
    typeof nk.agreementPrivatePem !== 'string' ||
    !isValidEd25519KeyPair(nk.identityPublicPem, nk.identityPrivatePem) ||
    !isValidX25519KeyPair(nk.agreementPublicPem, nk.agreementPrivatePem)
  ) {
    return null;
  }
  if (!Array.isArray(obj.keyEpochs) || obj.keyEpochs.length === 0) {
    return null;
  }
  const validEpochs: KeyEpochEntry[] = [];
  for (const item of obj.keyEpochs) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return null;
    }
    const e = item as Record<string, unknown>;
    if (findUnexpectedOwnProperty(e, ALLOWED_KEY_EPOCH_ENTRY_KEYS) !== null) {
      return null;
    }
    if (
      typeof e.gen !== 'number' ||
      !Number.isSafeInteger(e.gen) ||
      e.gen < 1 ||
      !isValidSymmetricGroupKey(e.keyBase64Url) ||
      typeof e.createdAt !== 'number' ||
      !Number.isFinite(e.createdAt)
    ) {
      return null;
    }
    if (e.rotatedOutAt !== undefined && (typeof e.rotatedOutAt !== 'number' || !Number.isFinite(e.rotatedOutAt))) {
      return null;
    }
    if (e.revoked !== undefined && typeof e.revoked !== 'boolean') {
      return null;
    }
    validEpochs.push({
      gen: e.gen,
      keyBase64Url: e.keyBase64Url,
      createdAt: e.createdAt,
      ...(e.rotatedOutAt !== undefined ? { rotatedOutAt: e.rotatedOutAt } : {}),
      ...(e.revoked !== undefined ? { revoked: e.revoked } : {}),
    });
  }
  return {
    groupId: obj.groupId,
    groupName: obj.groupName,
    joinKeyFingerprint: obj.joinKeyFingerprint,
    joinVerifier: obj.joinVerifier,
    nodeKeys: {
      identityPublicPem: nk.identityPublicPem,
      identityPrivatePem: nk.identityPrivatePem,
      agreementPublicPem: nk.agreementPublicPem,
      agreementPrivatePem: nk.agreementPrivatePem,
    },
    keyEpochs: validEpochs,
  };
}

export function parseValidHeldConfigEdit(rowPath: string, editJson: string): HeldConfigEdit | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(editJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (!ALLOWED_HELD_CONFIG_EDIT_KEYS.has(key)) {
      return null;
    }
  }
  if (
    typeof obj.path !== 'string' ||
    obj.path !== rowPath ||
    typeof obj.deleted !== 'boolean' ||
    typeof obj.queuedAt !== 'number' ||
    !Number.isFinite(obj.queuedAt)
  ) {
    return null;
  }
  if (obj.deleted && obj.value !== undefined) {
    return null;
  }
  if (!classifyConfigPath(rowPath).replicate) {
    return null;
  }
  if (obj.value !== undefined) {
    try {
      assertNoRawSecretInReplica(rowPath, obj.value);
    } catch {
      return null;
    }
  }
  return {
    path: obj.path,
    deleted: obj.deleted,
    ...(obj.deleted ? {} : { value: obj.value }),
    queuedAt: obj.queuedAt,
  };
}

export function parseValidConfigReplicaEntry(rowPath: string, entryJson: string): ConfigReplicaEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(entryJson);
  } catch {
    return null;
  }
  if (!classifyConfigPath(rowPath).replicate) {
    return null;
  }
  try {
    return normalizeConfigReplicaEntry(parsed as ConfigReplicaEntry, rowPath);
  } catch {
    return null;
  }
}
