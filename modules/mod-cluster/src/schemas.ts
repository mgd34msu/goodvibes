/** What comes in from another machine or from a person, checked before it is used. */
import { z } from 'zod';
import {
  AUTHORITY_KINDS,
  isPrototypeAuthorityKey,
  isValidAuthorityEntry,
  MUTABLE_AUTHORITY_KINDS,
} from './authority-record.ts';
import { assertValidConfigReplicaEntry } from './config-replication.ts';
import { isSurfaceId, MAX_CATCHUP_FENCING_TOKEN } from './election.ts';
import {
  isValidEd25519KeyPair,
  isValidEd25519PublicPem,
  isValidX25519KeyPair,
  isValidX25519PublicPem,
} from './group-crypto.ts';

export const NodePublicKeysSchema = z.object({
  identityPublicPem: z
    .string()
    .min(1)
    .refine(isValidEd25519PublicPem, 'Invalid Ed25519 identity public key PEM'),
  agreementPublicPem: z
    .string()
    .min(1)
    .refine(isValidX25519PublicPem, 'Invalid or low-order X25519 agreement public key PEM'),
}).strict();

export const NodeKeyBundleSchema = NodePublicKeysSchema.extend({
  identityPrivatePem: z.string().min(1),
  agreementPrivatePem: z.string().min(1),
})
  .strict()
  .refine(
    (keys) => isValidEd25519KeyPair(keys.identityPublicPem, keys.identityPrivatePem),
    'Ed25519 identity private key does not match identityPublicPem',
  )
  .refine(
    (keys) => isValidX25519KeyPair(keys.agreementPublicPem, keys.agreementPrivatePem),
    'X25519 agreement private key does not match agreementPublicPem',
  );

export const WrappedKeyEnvelopeSchema = z.object({
  version: z.literal(1),
  context: z.string().min(1),
  ephemeralPublicPem: z.string().min(1),
  ivBase64Url: z.string().min(1),
  tagBase64Url: z.string().min(1),
  ciphertextBase64Url: z.string(),
}).strict();

const AuthorityKindSchema = z.enum(AUTHORITY_KINDS);
export const MutableAuthorityKindSchema = z.enum(MUTABLE_AUTHORITY_KINDS);
export const AuthorityEntryIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((id) => !isPrototypeAuthorityKey(id), 'Invalid authority entry id');

export const CandidateNodeIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((id) => id !== '*', 'Candidate nodeId must not be reserved wildcard "*"')
  .refine((id) => !id.includes('@'), 'Candidate nodeId must not contain reserved "@" delimiter')
  .refine(
    (id) => !isPrototypeAuthorityKey(id) && !isPrototypeAuthorityKey(id.toLowerCase()),
    'Invalid candidate nodeId',
  );

export const MeshPeerIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((id) => id !== '*', 'Peer ID must not be reserved wildcard "*"')
  .refine((id) => !id.includes('@'), 'Peer ID must not contain reserved "@" delimiter')
  .refine(
    (id) => !isPrototypeAuthorityKey(id) && !isPrototypeAuthorityKey(id.toLowerCase()),
    'Invalid peer ID',
  );

const StrictActorIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((id) => id === id.trim() && id.trim().length > 0, 'Identifier must not have leading or trailing whitespace')
  .refine(
    (id) => id !== '*' && !id.includes('@'),
    'Identifier must not be reserved wildcard "*" or contain "@"',
  )
  .refine(
    (id) => !isPrototypeAuthorityKey(id) && !isPrototypeAuthorityKey(id.toLowerCase()),
    'Invalid identifier',
  );

export const AuthorityEntrySchema = z.object({
  kind: AuthorityKindSchema,
  id: z.string().min(1).max(256),
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  origin: StrictActorIdSchema,
  createdAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  parentKey: z.string().min(1).optional(),
  parentKeys: z.array(z.string().min(1)).optional(),
  state: z.record(z.unknown()),
  revoked: z.object({
    revokedBy: StrictActorIdSchema,
    reason: z.string(),
    removedUnder: z.string().optional(),
    at: z.number().finite(),
  }).strict().optional(),
})
  .strict()
  .refine(isValidAuthorityEntry, 'Invalid authority entry');

const EncryptedGroupPayloadSchema = z.object({
  v: z.literal(1),
  ivBase64Url: z.string().min(1),
  tagBase64Url: z.string().min(1),
  ciphertextBase64Url: z.string(),
}).strict();

export const SignedAuthorityDeltaSchema = z.object({
  groupId: z.string().min(1),
  senderNodeId: StrictActorIdSchema,
  entries: z.array(AuthorityEntrySchema),
  sealedEntries: z.record(WrappedKeyEnvelopeSchema).optional(),
  sealedEntriesCiphertext: EncryptedGroupPayloadSchema.optional(),
  sealedKeyEpochs: z.record(WrappedKeyEnvelopeSchema).optional(),
  issuedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  compactionHorizonMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  signature: z.string().min(1),
})
  .strict()
  .refine((delta) => {
    const seen = new Set<string>();
    for (const entry of delta.entries) {
      const key = `${entry.kind}:${entry.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
    }
    return true;
  }, 'Authority delta contains duplicate entry keys');

export const ConfigReplicaEntrySchema = z.object({
  path: z.string().min(1),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  origin: StrictActorIdSchema,
  deleted: z.boolean(),
  value: z.unknown().optional(),
  updatedAt: z.number().finite(),
})
  .strict()
  .refine((e) => !e.deleted || e.value === undefined, {
    message: 'Deleted config replica entry must not include value',
  })
  .refine((e) => {
    try {
      assertValidConfigReplicaEntry(e.path, e);
      return true;
    } catch {
      return false;
    }
  }, 'Invalid config replica entry');

export const ConfigReplicaStateSchema = z.object({
  entries: z.record(ConfigReplicaEntrySchema),
}).strict();

export const AdmissionBundleSchema = z.object({
  groupId: z.string().min(1),
  groupName: z.string().trim().min(1),
  joinVerifier: z.string().trim().min(1),
  joinKeyFingerprint: z.string().trim().min(1),
  authorityDelta: SignedAuthorityDeltaSchema,
  senderPublicKeys: NodePublicKeysSchema,
  configSnapshot: ConfigReplicaStateSchema,
  fencingTokens: z
    .record(z.number().int().min(1).max(MAX_CATCHUP_FENCING_TOKEN))
    .refine(
      (rec) => Object.keys(rec).every((k) => isSurfaceId(k) && !isPrototypeAuthorityKey(k)),
      'Invalid surfaceId in fencingTokens',
    )
    .optional(),
}).strict();
