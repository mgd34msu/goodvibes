/**
 * Brings a machine into the user's group with two texts that the user carries over: the new machine makes a request, a
 * machine of the group answers it, and with the answer the new one joins. The private keys stay where they were made.
 */
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { z } from 'zod';
import { firstChars } from '@goodvibes/contracts';
import { MAX_AUTHORITY_CLOCK_SKEW_MS } from './authority-record.ts';
import type { ClusterClock } from './clock.ts';
import {
  deriveJoinVerifier,
  generateNodeKeyBundle,
  openSealedEnvelope,
  sealForMember,
  signWithIdentity,
  verifyWithIdentity,
  type NodeKeyBundle,
} from './group-crypto.ts';
import type { ClusterGroupRuntime } from './mesh-group-runtime.ts';
import type { ClusterMemberView, ClusterSecretStore } from './mesh-types.ts';
import { AddressesSchema } from './own-addresses.ts';
import { AdmissionBundleSchema, CandidateNodeIdSchema, NodeKeyBundleSchema, NodePublicKeysSchema, WrappedKeyEnvelopeSchema } from './schemas.ts';

const CLUSTER_JOIN_REQUEST_SECRET_KEY = 'GOODVIBES_CLUSTER_JOIN_REQUEST';
const MADE_AT_KEY = 'joining.madeAt';

type TextKind = 'request' | 'answer';

const TEXT_VERSION = 1;
const CHECK_CHARS = 8;
const TEXT = new RegExp(`goodvibes-(request|answer)\\.(\\d+)\\.([\\w-]+)\\.([\\w-]{${CHECK_CHARS}})`);
/** What a text unpacks to at most, so that a made-up one can't fill the memory. */
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;

const BELONGS_HERE: Record<TextKind, string> = {
  request: 'The request of the new machine belongs here. It is one long line that begins with "goodvibes-request".',
  answer: 'The answer from a machine of the group belongs here. It is one long line that begins with "goodvibes-answer".',
};
const INCOMPLETE = 'This text is not complete. Copy it again from its beginning to its end.';
const CHANGED = 'This text was changed on its way. Copy it again.';

const checkOf = (text: string): string => createHash('sha256').update(text).digest('base64url').slice(0, CHECK_CHARS);

const pack = (value: unknown): Buffer => deflateRawSync(JSON.stringify(value));
const unpack = (packed: Buffer): unknown => JSON.parse(inflateRawSync(packed, { maxOutputLength: MAX_UNPACKED_BYTES }).toString('utf8'));

function writeText(kind: TextKind, value: unknown): string {
  const text = `goodvibes-${kind}.${TEXT_VERSION}.${pack(value).toString('base64url')}`;
  return `${text}.${checkOf(text)}`;
}

function readText<T>(kind: TextKind, pasted: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): T {
  // Mail programs and terminals break long lines.
  const text = pasted.replace(/\s+/g, '');
  if (!text) throw new Error(BELONGS_HERE[kind]);
  if (/^gvj1-/i.test(text)) throw new Error(`This is a join key. ${BELONGS_HERE[kind]}`);
  const other: TextKind = kind === 'request' ? 'answer' : 'request';
  if (text.includes(`goodvibes-${other}.`)) {
    throw new Error(`This is ${other === 'answer' ? 'an answer, which belongs on the new machine' : 'a request, which belongs on a machine of the group'}. ${BELONGS_HERE[kind]}`);
  }
  if (!text.includes(`goodvibes-${kind}.`)) throw new Error(`This is something else, or its beginning is missing. ${BELONGS_HERE[kind]}`);
  const [, , version = '', packed = '', check] = TEXT.exec(text) ?? [];
  if (Number(version) > TEXT_VERSION) throw new Error('This text comes from a newer GoodVibes. Update GoodVibes on this machine first.');
  if (checkOf(`goodvibes-${kind}.${version}.${packed}`) !== check) throw new Error(INCOMPLETE);
  let value: unknown;
  try {
    value = unpack(Buffer.from(packed, 'base64url'));
  } catch (err) {
    throw new Error(CHANGED, { cause: err });
  }
  return readAs(schema, value);
}

function readAs<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown): T {
  const read = schema.safeParse(value);
  if (!read.success) throw new Error(CHANGED, { cause: read.error });
  return read.data;
}

const SignedSchema = z.object({ body: z.string(), signature: z.string() });
type Signed = z.infer<typeof SignedSchema>;

const RequestSchema = z.object({
  id: CandidateNodeIdSchema,
  label: z.string().trim().min(1).max(64),
  version: z.string().trim().min(1).max(32),
  keys: NodePublicKeysSchema,
  madeAt: z.number().int().nonnegative(),
  addresses: AddressesSchema,
});

const AnswerSchema = z.object({
  groupId: z.string().min(1),
  id: z.string().min(1),
  /** Which request of that machine it answers. */
  keys: z.string().min(1),
  sealed: WrappedKeyEnvelopeSchema,
});

/** `cards`: where the machines of the group can be reached, each signed by the machine itself (see `address-cards.ts`). */
const AnswerBodySchema = z.object({ bundle: AdmissionBundleSchema, cards: z.array(z.unknown()) });

const PendingSchema = z.object({ nodeKeys: NodeKeyBundleSchema, madeAt: z.number().int().nonnegative() });
type Pending = z.infer<typeof PendingSchema>;

const signedPart = (kind: TextKind, body: string): string => `goodvibes-${kind}:${body}`;
const SEAL_CONTEXT = 'goodvibes-answer';
const sealedFor = (groupId: string, id: string, joinVerifier: string): string => [groupId, id, joinVerifier].join('\n');
const nameOfKeys = (identityPublicPem: string): string => createHash('sha256').update(identityPublicPem).digest('base64url');

function readSigned<T>(kind: TextKind, signed: Signed, schema: z.ZodType<T, z.ZodTypeDef, unknown>, signerOf: (body: T) => string): T {
  const body = readAs(schema, parseJson(signed.body));
  if (!verifyWithIdentity(signerOf(body), signedPart(kind, signed.body), signed.signature)) throw new Error(CHANGED);
  return body;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

type AdmissionRefusal = Extract<Awaited<ReturnType<ClusterGroupRuntime['admitMember']>>, { readonly ok: false }>;

function admissionRefused({ code, reason }: AdmissionRefusal, label: string): Error {
  const words: Record<AdmissionRefusal['code'], string> = {
    NOT_IN_GROUP: 'This machine is not in a group any more.',
    INVALID_CANDIDATE_ID: CHANGED,
    INVALID_CANDIDATE_KEYS: CHANGED,
    OUTDATED_CANDIDATE_KEYS: `This request is too old: ${label} has joined with a newer one since. Take the request it shows now.`,
    RATE_LIMITED: 'Too many wrong join keys. Try again in a minute.',
    BAD_JOIN_KEY: 'This is not the join key of the group.',
    FORGOTTEN_REJOIN_BLOCKED: `${label} was removed from the group with this join key. Make a new join key first, then let it in with that one.`,
    JOIN_VERIFIER_DESYNCED: 'This machine does not have the newest join key of the group yet. Let the new machine in on another one, or make a new join key here.',
  };
  return new Error(words[code], { cause: new Error(reason) });
}

export interface GroupJoiningOptions {
  readonly db: Database;
  readonly group: ClusterGroupRuntime;
  readonly secretStore: ClusterSecretStore;
  readonly clock: Pick<ClusterClock, 'now'>;
  /** Where the others reach this machine as soon as it listens for them. */
  readonly ownAddresses: () => string[];
  /** Connects to that machine in the background, and goes on trying. */
  readonly keepLink: (nodeId: string, addresses: readonly string[]) => void;
  /** The address cards of the group, this machine's too. */
  readonly cards: () => readonly unknown[];
  /** Connects to the machines these cards are from. */
  readonly takeCards: (cards: readonly unknown[]) => void;
}

export class GroupJoining {
  /** Creating and joining run one after the other, so that a second press finds the machine in the group. */
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: GroupJoiningOptions) {}

  create(input: { readonly name: string; readonly joinKey?: string | undefined }): ReturnType<ClusterGroupRuntime['createGroup']> {
    return this.inTurn(() => {
      this.assertWithoutGroup();
      return this.options.group.createGroup(input);
    });
  }

  request(): { readonly text: string; readonly nodeId: string; readonly label: string } {
    this.assertWithoutGroup();
    const { nodeId, label, version } = this.options.group.getStatus();
    const { nodeKeys, madeAt } = this.pending() ?? this.begin();
    const { identityPublicPem, agreementPublicPem } = nodeKeys;
    const body = JSON.stringify({
      id: nodeId,
      label: firstChars(label, 64),
      version,
      keys: { identityPublicPem, agreementPublicPem },
      madeAt,
      addresses: this.options.ownAddresses(),
    } satisfies z.input<typeof RequestSchema>);
    const signature = signWithIdentity(nodeKeys.identityPrivatePem, signedPart('request', body));
    return { text: writeText('request', { body, signature } satisfies Signed), nodeId, label };
  }

  /** `label`: what the computer is called. `name`: what the new machine is called in the group. */
  async admit(input: { readonly request: string; readonly joinKey: string }): Promise<{ readonly text: string; readonly label: string; readonly name: string }> {
    const { group } = this.options;
    const { id, label, version, keys, madeAt, addresses } = readSigned(
      'request', readText('request', input.request, SignedSchema), RequestSchema, (body) => body.keys.identityPublicPem,
    );
    if (id === group.nodeId) throw new Error('This is the request of this machine itself. It belongs on a machine that is in the group.');
    if (this.groupName() === null) throw new Error('This machine is not in a group itself. Create one here first, or let the new machine in on one that is in a group.');
    if (!input.joinKey.trim()) throw new Error('The join key of the group is needed to let a machine in.');

    const admission = await group.admitMember({
      candidateNodeId: id,
      candidateLabel: label,
      candidateVersion: version,
      candidatePublicKeys: keys,
      candidateKeysMadeAt: madeAt,
      joinKey: input.joinKey,
    });
    if (!admission.ok) throw admissionRefused(admission, label);
    this.options.keepLink(id, addresses);

    const { bundle } = admission;
    const body = JSON.stringify({ bundle, cards: this.options.cards() });
    const signed: Signed = { body, signature: group.signAsMember(signedPart('answer', body)) };
    const text = writeText('answer', {
      groupId: bundle.groupId,
      id,
      keys: nameOfKeys(keys.identityPublicPem),
      sealed: sealForMember(keys.agreementPublicPem, pack(signed), SEAL_CONTEXT, sealedFor(bundle.groupId, id, bundle.joinVerifier)),
    } satisfies z.input<typeof AnswerSchema>);
    return { text, label, name: group.listMembers().find(({ nodeId }) => nodeId === id)?.label ?? label };
  }

  join(input: { readonly answer: string; readonly joinKey: string }): Promise<{ readonly members: readonly ClusterMemberView[] }> {
    return this.inTurn(async () => {
      const { group, secretStore, clock } = this.options;
      const answer = readText('answer', input.answer, AnswerSchema);
      if (answer.id !== group.nodeId) throw new Error('This answer is for another machine. Use it on the one whose request it answers.');
      if (this.groupName() !== null && group.getStatus().groupId === answer.groupId) return { members: group.listMembers() };
      this.assertWithoutGroup();
      const pending = this.pending();
      if (!pending || nameOfKeys(pending.nodeKeys.identityPublicPem) !== answer.keys) {
        throw new Error('This answer is for an earlier request of this machine. Take the request it shows now to a machine of the group, and use the answer to that one.');
      }
      if (!input.joinKey.trim()) throw new Error('The join key of the group is needed to join it.');

      const signed = await this.open(answer, pending.nodeKeys, input.joinKey);
      const { bundle, cards } = readSigned('answer', signed, AnswerBodySchema, (body) => body.bundle.senderPublicKeys.identityPublicPem);
      const { issuedAt = 0 } = bundle.authorityDelta;
      if (issuedAt > clock.now() + MAX_AUTHORITY_CLOCK_SKEW_MS) {
        throw new Error('The clocks of the two machines are more than five minutes apart. Set them right, then join again.');
      }
      const joined = group.joinFromAdmissionBundle({ nodeKeys: pending.nodeKeys, bundle });
      if (!joined.ok) {
        throw new Error('This answer can\'t be used. Let the machine of the group answer the same request once more.', { cause: new Error(joined.reason) });
      }
      secretStore.delete(CLUSTER_JOIN_REQUEST_SECRET_KEY);
      this.options.takeCards(cards);
      return { members: group.listMembers() };
    });
  }

  private async open(answer: z.infer<typeof AnswerSchema>, nodeKeys: NodeKeyBundle, joinKey: string): Promise<Signed> {
    const joinVerifier = await deriveJoinVerifier(joinKey, answer.groupId);
    try {
      return readAs(SignedSchema, unpack(openSealedEnvelope(
        nodeKeys.agreementPrivatePem, answer.sealed, SEAL_CONTEXT, sealedFor(answer.groupId, answer.id, joinVerifier),
      )));
    } catch (err) {
      throw new Error('This is not the join key with which this machine was let in. If the group has got a new one since, let a machine of the group answer the same request once more.', { cause: err });
    }
  }

  private inTurn<T>(run: () => Promise<T>): Promise<T> {
    const mine = this.last.then(run);
    this.last = mine.catch(() => {});
    return mine;
  }

  /** The group this machine is in; one that it was removed from doesn't count. */
  private groupName(): string | null {
    const { inGroup, groupName, nodeId } = this.options.group.getStatus();
    return inGroup && !this.options.group.isMemberRevoked(nodeId) ? groupName : null;
  }

  private assertWithoutGroup(): void {
    const name = this.groupName();
    if (name !== null) throw new Error(`This machine is in the group "${name}" already. It has to leave that one first.`);
  }

  private pending(): Pending | undefined {
    const stored = this.options.secretStore.get(CLUSTER_JOIN_REQUEST_SECRET_KEY);
    return stored === null ? undefined : PendingSchema.safeParse(parseJson(stored)).data;
  }

  private begin(): Pending {
    const { db, secretStore, clock } = this.options;
    const { value_json: last = '0' } = db.query<{ value_json: string }, [string]>('SELECT value_json FROM mod_cluster_meta WHERE key = ?').get(MADE_AT_KEY) ?? {};
    // Later than the one before, also when the clock was set back.
    const pending: Pending = { nodeKeys: generateNodeKeyBundle(), madeAt: Math.max(clock.now(), Number(last) + 1) };
    db.query('INSERT OR REPLACE INTO mod_cluster_meta (key, value_json) VALUES (?, ?)').run(MADE_AT_KEY, String(pending.madeAt));
    secretStore.set(CLUSTER_JOIN_REQUEST_SECRET_KEY, JSON.stringify(pending), 'daemon-needed');
    return pending;
  }
}
