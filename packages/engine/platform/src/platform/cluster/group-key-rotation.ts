import { summarizeError } from '../utils/error-display.js';
import { authorityKey, type AnyAuthorityEntry, type AuthorityHead, type AuthorityKey, type AuthorityView } from './authority-record.js';
import type { AuthorityChange, AuthorityRecordFile } from './authority-record-file.js';
import type { EpochSecrets } from './authority-sync.js';
import {
  deriveJoinVerifier,
  generateGroupKey,
  generateGroupSigningKeyPair,
  generateJoinKey,
  signWithIdentity,
  verifyWithIdentity,
} from './group-crypto.js';
import { joinKeyFingerprint } from './group-membership.js';
import {
  GroupKeyNotSavedError,
  type ClusterGroupRuntimeOptions,
  type RevocationPlan,
  type RotationResult,
} from './group-runtime-types.js';
import {
  isGroupEntry,
  keyEpochEntryId,
  keyEpochsFromRecord,
  MAX_GROUP_MEMBERS,
  memberEntryId,
  nextMembershipGeneration,
  normalizeDisplayName,
  originBindingHolds,
  type GroupStateDocument,
} from './group-state.js';
import {
  GROUP_MATERIAL_SECRET_KEY,
  keyCommitment,
  readGroupKeyMaterial,
  withGroupKey,
  type GroupKeyMaterial,
  type GroupKeyRecord,
  type GroupSigningMaterial,
  type KeyAcceptance,
  type KeyEpochFacts,
} from './group-store.js';
import { ClusterMembershipOperationError } from './membership-operation.js';
import type { ClusterKeyring } from './protocol-envelope.js';

export interface GroupKeyRotationHost {
  readonly options: ClusterGroupRuntimeOptions;
  readonly record: AuthorityRecordFile;
  readonly getMaterial: () => GroupKeyMaterial | null;
  readonly setMaterial: (material: GroupKeyMaterial) => void;
  readonly requireMaterial: () => GroupKeyMaterial;
  readonly getState: () => GroupStateDocument | null;
  readonly getEpochs: () => ReadonlyMap<number, KeyEpochFacts>;
  readonly getAcceptance: () => KeyAcceptance | null;
  readonly hasKeyring: () => boolean;
  readonly clearKeyringIfStopping: () => void;
  readonly keyring: () => ClusterKeyring;
  readonly isStoppingOrTransitioning: () => boolean;
  readonly getMaterialWriteFailing: () => boolean;
  readonly setMaterialWriteFailing: (value: boolean) => void;
  readonly refreshFromRecord: () => void;
  readonly commitMaterial: (material: GroupKeyMaterial, base?: GroupKeyMaterial) => Promise<void>;
  readonly writeGroupRecord: <T>(change: (state: GroupStateDocument, groupId: string, view: AuthorityView) => AuthorityChange<T>) => Promise<T>;
  readonly persistenceUnknown: () => ClusterMembershipOperationError;
}

/** A signing key pair whose private half signs what its public half verifies. */
function signingPairMatches(pair: GroupSigningMaterial): boolean {
  try { return verifyWithIdentity(pair.publicKey, 'goodvibes-cluster-signing-check', signWithIdentity(pair, 'goodvibes-cluster-signing-check')); }
  catch { return false; }
}

/** Two copies of key material hold the same facts, compared in the store's own format. */
function sameMaterial(a: GroupKeyMaterial, b: GroupKeyMaterial): boolean {
  const canonical = (material: GroupKeyMaterial) => JSON.stringify(readGroupKeyMaterial(JSON.parse(JSON.stringify(material)) as unknown));
  return canonical(a) === canonical(b);
}

/**
 * The member that acts for the group when one member should: it mints the
 * next rotation, answers a join, answers a settings request that names no
 * machine. `excluding` is the machine asking, which never answers itself.
 *
 * The smallest node id among members heard from recently. A pure function of
 * replicated state, so every member reaches the same answer without any
 * negotiation, and if that machine is off the next one takes over by itself.
 *
 * If two of them mint at once, which a partition can cause, the tie is
 * broken by `preferredKeyRecord`, not by whoever shouted first.
 */
export function selectDesignatedMember(
  state: GroupStateDocument | null,
  selfNodeId: string,
  beaconSeconds: number,
  listeningSince: number | null,
  lastHeard: ReadonlyMap<string, number>,
  now: number,
  excluding?: string,
): string | null {
  // A machine whose roster is empty or does not list it (the roster file was
  // lost and no peer has gossiped yet) knows nothing about who is alive, and
  // would otherwise take itself for the minter and rotate the group's key
  // into a generation nobody else holds.
  if (!state || !state.members.some((member) => member.nodeId === selfNodeId)) return null;
  const aliveCutoff = now - Math.max(3 * beaconSeconds * 1_000, 60_000);
  // Until this process has listened for a whole window it cannot know who is
  // silent, so it counts every member as alive rather than taking the role.
  const warmingUp = listeningSince === null || listeningSince > aliveCutoff;
  const candidates = state.members
    .filter((member) => member.nodeId !== excluding
      && (member.nodeId === selfNodeId || warmingUp || (lastHeard.get(member.nodeId) ?? -Infinity) >= aliveCutoff))
    .map((member) => member.nodeId)
    .sort();
  return candidates[0] ?? null;
}

/**
 * Record an admission. A join is a new incarnation of the node at a
 * membership generation above every one held (a machine put back after a
 * removal included; its live older incarnation, if any, is retired in the
 * same write). A returning member whose agreement key or name changed is
 * updated in place: its incarnation, and so its membership, does not move.
 */
export function recordAdmissionChange(
  host: GroupKeyRotationHost,
  input: {
    readonly nodeId: string;
    readonly displayName: string;
    readonly identityKey: string;
    readonly agreementKey: string;
    readonly authorityOrigin?: string | undefined;
    readonly originProof?: string | undefined;
  },
  mode: 'join' | 'refresh',
): Promise<{ readonly state: GroupStateDocument } | { readonly refused: 'group-is-full' | 'not-on-the-roster' }> {
  const now = host.options.clock.now();
  return host.writeGroupRecord<{ readonly refused: 'group-is-full' | 'not-on-the-roster' } | null>((state, groupId) => {
    const live = state.members.find((member) => member.nodeId === input.nodeId);
    const displayName = normalizeDisplayName(input.displayName, input.nodeId.slice(0, 8));
    if (mode === 'refresh') {
      if (!live) return { kind: 'none', value: { refused: 'not-on-the-roster' as const } };
      return {
        kind: 'update',
        key: authorityKey('member', memberEntryId(groupId, live.nodeId, live.gen)),
        patch: { agreementKey: input.agreementKey, displayName },
        narrowsOrWidens: false,
        value: null,
      };
    }
    if (!live && state.members.length >= MAX_GROUP_MEMBERS) return { kind: 'none', value: { refused: 'group-is-full' as const } };
    const gen = nextMembershipGeneration(state, input.nodeId);
    // The joiner's record id, bound by its own identity key: entries it
    // writes are then checked against its membership (rule 7).
    const bound = input.authorityOrigin && input.originProof
      && originBindingHolds(input.identityKey, groupId, input.nodeId, input.authorityOrigin, input.originProof)
      ? { authorityOrigin: input.authorityOrigin, originProof: input.originProof } : {};
    const changes: AuthorityChange<unknown>[] = [{
      kind: 'issue',
      value: null,
      entries: [{
        kind: 'member',
        id: memberEntryId(groupId, input.nodeId, gen),
        public: {
          nodeId: input.nodeId,
          gen,
          displayName,
          identityKey: input.identityKey,
          agreementKey: input.agreementKey,
          admittedAt: Math.trunc(now),
          ...bound,
        },
      }],
    }];
    if (live) changes.push({ kind: 'revoke', key: authorityKey('member', memberEntryId(groupId, live.nodeId, live.gen)), by: host.options.nodeId, reason: 'joined again with new keys', value: null });
    return { kind: 'many', changes, value: null };
  }).then((value) => value ?? { state: host.getState()! });
}

/**
 * What a grant hands a machine besides the join key: the keys this machine
 * accepts right now, the group's entries of the record and its head. Null
 * when this machine has no roster to hand over.
 */
export function buildGrantContents(
  host: GroupKeyRotationHost,
): { readonly keys: readonly GroupKeyRecord[]; readonly entries: readonly AnyAuthorityEntry[]; readonly head: AuthorityHead | null } | null {
  const material = host.getMaterial(), acceptance = host.getAcceptance();
  const view = host.record.view();
  if (!material || !acceptance || !view) return null;
  const accepted = host.keyring().acceptedGenerations();
  const keys = material.keys.filter((record) => accepted.includes(record.generation));
  const entries = [...view.record.entries.values()].filter((entry) => isGroupEntry(entry, material.groupId)).map((entry) => ({ ...entry, private: null }) as AnyAuthorityEntry);
  return { keys, entries, head: view.head };
}

/**
 * The secrets of these key generations, for a current member: each only
 * when the key held here matches the record's commitment for it. The signing
 * key and the join key go with a generation when they are the ones the
 * record says were in force from it. With null, the catch-up set.
 */
export function collectEpochSecrets(
  host: GroupKeyRotationHost,
  epochs: readonly number[] | null,
): readonly EpochSecrets[] {
  const material = host.getMaterial(), acceptance = host.getAcceptance();
  if (!material || !acceptance) return [];
  const wanted = epochs ?? host.keyring().acceptedGenerations();
  const knownEpochs = host.getEpochs();
  const out: EpochSecrets[] = [];
  for (const epoch of wanted) {
    const facts = knownEpochs.get(epoch);
    const held = material.keys.find((record) => record.generation === epoch);
    if (!facts || !held || keyCommitment(material.groupId, epoch, held.key) !== facts.keyCommitment) continue;
    const signing = material.groupSigning.generation === facts.signing.generation && material.groupSigning.publicKey === facts.signing.publicKey
      ? material.groupSigning : null;
    out.push({ epoch, groupKey: held.key, signing, joinKey: material.joinVerifier === facts.joinVerifier ? material.joinKey : null });
  }
  return out;
}

/**
 * Take key generations a current member sent. Each key is taken only when
 * it matches the record's commitment for its generation; a signing key only
 * when it is the pair the record names and it signs; a join key only when it
 * derives the verifier in force from the newest generation.
 */
export async function installEpochSecretsNow(
  host: GroupKeyRotationHost,
  secrets: readonly EpochSecrets[],
): Promise<void> {
  const base = host.getMaterial();
  if (!base || host.isStoppingOrTransitioning()) return;
  const now = host.options.clock.now();
  const epochs = host.getEpochs();
  let newestEpoch = -1;
  for (const facts of epochs.values()) newestEpoch = Math.max(newestEpoch, facts.epoch);
  const inForce = epochs.get(newestEpoch);
  let next = base;
  const taken: number[] = [];
  for (const secret of [...secrets].sort((a, b) => a.epoch - b.epoch)) {
    const facts = epochs.get(secret.epoch);
    if (!facts || keyCommitment(base.groupId, secret.epoch, secret.groupKey) !== facts.keyCommitment) continue;
    const held = next.keys.find((record) => record.generation === secret.epoch);
    if (held?.key !== secret.groupKey) {
      next = withGroupKey(next, { generation: secret.epoch, key: secret.groupKey, createdAt: facts.createdAt, mintedBy: facts.mintedBy, adoptedAt: Math.trunc(now) },
        Math.max(secret.epoch, host.getAcceptance()?.current ?? 0), now);
      taken.push(secret.epoch);
    }
    const signing = secret.signing;
    // A newer signing generation, or the record's pair for the one held when
    // this machine minted its own for the same generation and lost (rule 3).
    const signingBehind = signing !== null && (signing.generation > next.groupSigning.generation
      || (signing.generation === next.groupSigning.generation && next.groupSigning.publicKey !== signing.publicKey));
    if (signing && signingBehind && signing.generation === facts.signing.generation
      && signing.publicKey === facts.signing.publicKey && signingPairMatches(signing)) next = { ...next, groupSigning: signing };
    if (secret.joinKey && inForce && facts.joinVerifier === inForce.joinVerifier && next.joinVerifier !== inForce.joinVerifier) {
      const derived = await deriveJoinVerifier(secret.joinKey, next.joinSalt).catch(() => null);
      if (derived === inForce.joinVerifier) next = { ...next, joinKey: secret.joinKey, joinVerifier: derived };
      else host.options.logger.warn('cluster: a member sent a join key that does not match the group\'s record; the join key was left unchanged');
    }
  }
  if (next === base) return;
  await host.commitMaterial(next, base);
  if (taken.length > 0) host.options.logger.info('cluster: adopted a replacement group key', { generation: Math.max(...taken) });
}

/**
 * A key material write was refused. The secrets store owns the fact of what
 * it holds, so ask it once: the new material means the write landed and is
 * adopted; the previous material means nothing changed, this machine keeps
 * its keys and the caller's next pass writes again. Only when the store
 * cannot be read, or holds something else, is the outcome unknown; then
 * housekeeping reads it again on every pass until it answers.
 */
export async function settleRefusedMaterialWrite(
  host: GroupKeyRotationHost,
  error: unknown,
  written: GroupKeyMaterial,
  previous: GroupKeyMaterial | null,
): Promise<void> {
  const cause = summarizeError(error);
  let stored: GroupKeyMaterial | null | 'unreadable';
  try {
    const raw = await host.options.secrets.get(GROUP_MATERIAL_SECRET_KEY);
    stored = raw === null ? null : readGroupKeyMaterial(JSON.parse(raw) as unknown) ?? 'unreadable';
  } catch { stored = 'unreadable'; }
  if (stored !== 'unreadable' && stored !== null && sameMaterial(stored, written)) {
    host.setMaterial(written); host.setMaterialWriteFailing(false);
    host.refreshFromRecord();
    host.clearKeyringIfStopping();
    host.options.logger.warn('cluster: a group key save reported a failure but the store holds the new key; continuing with it', { error: cause });
    return;
  }
  if (stored !== 'unreadable' && stored !== null && previous !== null && sameMaterial(stored, previous)) {
    if (!host.getMaterialWriteFailing()) {
      host.setMaterialWriteFailing(true);
      host.options.logger.warn('cluster: the group key could not be saved; this machine keeps the key it holds and saves again on the next pass', {
        error: cause,
        action: 'if this repeats, check the secrets store and its keyfile',
      });
    }
    throw new GroupKeyNotSavedError(cause);
  }
  host.options.logger.error('cluster: a group key save failed and the store could not confirm what it holds; this machine is out of its group until it can', {
    error: cause,
    action: 'the store is read again every 30 seconds; check the secrets store and its keyfile',
  });
  throw host.persistenceUnknown();
}

/**
 * Mint a removal's replacement join key. Done BEFORE the removal is
 * recorded, so the derivation's wait does not sit between telling the group
 * a machine is gone and taking its join key away.
 */
export async function prepareGroupRevocation(host: GroupKeyRotationHost): Promise<RevocationPlan> {
  const material = host.requireMaterial();
  const joinKey = generateJoinKey();
  const joinVerifier = await deriveJoinVerifier(joinKey, material.joinSalt);
  // The join key the removal is made under is the one the record has in
  // force (its newest generation), which every member admits by; local
  // material is read only when the record names no generation yet.
  let newest: KeyEpochFacts | undefined;
  for (const facts of host.getEpochs().values()) if (!newest || facts.epoch > newest.epoch) newest = facts;
  return { join: { joinKey, joinVerifier }, removedUnder: joinKeyFingerprint(newest?.joinVerifier ?? material.joinVerifier) };
}

/** Whether the record holds generation `generation` with this commitment. */
function recordHoldsEpoch(record: AuthorityRecordFile, groupId: string, generation: number, commitment: string): boolean {
  const view = record.view();
  return !!view && keyEpochsFromRecord(view.record, groupId).get(generation)?.keyCommitment === commitment;
}

/**
 * Put back the material a rotation replaced when the record did not take the
 * rotation, so this machine never admits or shows a join key no generation
 * in the record names. Skipped when other material was adopted meanwhile.
 */
async function restoreRotatedMaterial(host: GroupKeyRotationHost, previous: GroupKeyMaterial, rotated: GroupKeyMaterial): Promise<void> {
  if (host.getMaterial() !== rotated) return;
  try {
    await host.commitMaterial(previous, rotated);
  } catch (error) {
    host.options.logger.warn('cluster: the previous group key could not be put back after a key replacement the group did not record', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Replace the group key: one record write and one key-material write.
 */
export async function rotateGroupKeyMaterial(
  host: GroupKeyRotationHost,
  cause: 'scheduled' | 'revocation',
  reason: string,
  plan?: RevocationPlan,
  removal?: { readonly nodeId: string },
): Promise<RotationResult> {
  const join = cause === 'revocation' ? (plan ?? await prepareGroupRevocation(host)).join : undefined;
  // Read after the derivation, so a generation taken meanwhile is built on.
  const material = host.requireMaterial();
  const acceptance = host.getAcceptance();
  if (!host.hasKeyring() || !acceptance) throw new ClusterMembershipOperationError('abandoned');
  const now = Math.trunc(host.options.clock.now());
  let newestEpoch = acceptance.current;
  let newest: KeyEpochFacts | undefined;
  let signingGeneration = material.groupSigning.generation;
  for (const facts of host.getEpochs().values()) {
    if (facts.epoch >= newestEpoch) { newestEpoch = facts.epoch; newest = facts; }
    signingGeneration = Math.max(signingGeneration, facts.signing.generation);
  }
  const generation = newestEpoch + 1;
  const key = generateGroupKey();
  const signing: GroupSigningMaterial | null = cause === 'revocation' ? { ...generateGroupSigningKeyPair(), generation: signingGeneration + 1 } : null;
  const rotated: GroupKeyMaterial = {
    ...withGroupKey(material, { generation, key, createdAt: now, mintedBy: host.options.nodeId, adoptedAt: now }, generation, now),
    ...(join ? { joinKey: join.joinKey, joinVerifier: join.joinVerifier } : {}),
    ...(signing ? { groupSigning: signing } : {}),
  };
  const facts: KeyEpochFacts = {
    epoch: generation,
    cause,
    mintedBy: host.options.nodeId,
    createdAt: now,
    keyCommitment: keyCommitment(material.groupId, generation, key),
    // A scheduled generation keeps what the record says is in force, so a
    // machine behind on the signing or join key cannot move the group back.
    signing: signing
      ? { publicKey: signing.publicKey, generation: signing.generation }
      : newest?.signing ?? { publicKey: material.groupSigning.publicKey, generation: material.groupSigning.generation },
    joinVerifier: join ? join.joinVerifier : newest?.joinVerifier ?? material.joinVerifier,
  };
  // `material` is what this rotation was derived from: if a generation from
  // another member was taken meanwhile, this one is abandoned rather than laid over it.
  await host.commitMaterial(rotated, material);
  const removedUnder = plan?.removedUnder;
  const written = await host.writeGroupRecord<boolean>((state, groupId, view) => {
    // Another member's generation reached this record while the key was
    // being saved: this rotation is abandoned rather than laid over it.
    if (keyEpochsFromRecord(view.record, groupId).has(generation)) return { kind: 'none', value: false };
    const changes: AuthorityChange<unknown>[] = [];
    const member = removal ? state.members.find((entry) => entry.nodeId === removal.nodeId) : undefined;
    if (member) {
      const memberKey: AuthorityKey = authorityKey('member', memberEntryId(groupId, member.nodeId, member.gen));
      // Rule 7: the newest write this record holds from the removed
      // machine's home is the last one that stands; anything it writes
      // after this is refused by every member.
      const origin = (view.entry('member', memberEntryId(groupId, member.nodeId, member.gen))?.public as { readonly authorityOrigin?: unknown } | undefined)?.authorityOrigin;
      let originCutoff = -1;
      if (typeof origin === 'string') {
        for (const entry of view.record.entries.values()) {
          if (entry.origin === origin) originCutoff = Math.max(originCutoff, entry.rev);
          if (entry.revoked?.origin === origin) originCutoff = Math.max(originCutoff, entry.revoked.rev);
        }
      }
      const patch = { ...(removedUnder ? { removedUnder } : {}), ...(typeof origin === 'string' ? { originCutoff } : {}) };
      if (Object.keys(patch).length > 0) changes.push({ kind: 'update', key: memberKey, patch, narrowsOrWidens: false, value: null });
      changes.push({ kind: 'revoke', key: memberKey, by: host.options.nodeId, reason: 'removed by the operator', value: null });
    }
    changes.push({ kind: 'issue', value: null, entries: [{ kind: 'key-epoch', id: keyEpochEntryId(groupId, generation), public: facts }] });
    // Generations below the previous one are never accepted again; revoked,
    // they are dropped from every copy once all members hold this change.
    for (const older of keyEpochsFromRecord(view.record, groupId).values()) {
      const olderKey: AuthorityKey = authorityKey('key-epoch', keyEpochEntryId(groupId, older.epoch));
      if (older.epoch < generation - 1 && !view.isRevoked(olderKey)) {
        changes.push({ kind: 'revoke', key: olderKey, by: host.options.nodeId, reason: 'replaced by a newer generation', value: null });
      }
    }
    return { kind: 'many', changes, value: true };
  }).catch(async (error: unknown) => {
    // The write failed: unless the record took this generation anyway, local
    // keys go back to what the record has in force.
    if (!recordHoldsEpoch(host.record, material.groupId, generation, facts.keyCommitment)) await restoreRotatedMaterial(host, material, rotated);
    throw error;
  });
  if (!written) {
    await restoreRotatedMaterial(host, material, rotated);
    throw new ClusterMembershipOperationError('abandoned');
  }
  host.options.logger.info('cluster: the group key was replaced', {
    generation,
    cause,
    reason,
    members: host.getState()?.members.length ?? 0,
  });
  return { generation };
}
