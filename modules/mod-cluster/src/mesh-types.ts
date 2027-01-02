import type { Database } from 'bun:sqlite';
import { ToldTimeSchema } from '@goodvibes/kernel';
import { z } from 'zod';
import type { AuthorityEntry } from './authority-record.ts';
import type { ClusterClock } from './clock.ts';
import type { ClusterRoleName, ElectionMessage, SurfaceElectionSnapshot } from './election.ts';
import type { NodeKeyBundle } from './group-crypto.ts';
import { MAX_DATAGRAM_SKEW_MS, MAX_ENVELOPE_BYTES, type KeyEpochEntry } from './protocol-envelope.ts';

export type ClusterSecretScope = 'daemon-needed' | 'surface-local';

export interface ClusterSecretStore {
  get(key: string): string | null;
  set(key: string, value: string, scope?: ClusterSecretScope): void;
  delete(key: string): boolean;
}

/** Ephemeral in-memory secret store used ONLY when no external encrypted vault is injected (never touches SQLite). */
export function createEphemeralClusterSecretStore(): ClusterSecretStore {
  const map = new Map<string, string>();
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, value) => {
      map.set(key, value);
    },
    delete: (key) => map.delete(key),
  };
}

export interface InboundAuthAttempt {
  readonly connId: string;
  readonly claimedPeerId: string;
  readonly challenge: string;
  readonly raw: string;
}

export interface InboundAuthDecision {
  readonly authenticated: boolean;
  readonly peerId?: string | undefined;
  readonly consumed: boolean;
  /** When true, drop the frame without counting toward pre-auth disconnect (e.g. local node has not joined a group yet). */
  readonly deferClose?: boolean | undefined;
  /** Optional server-signed `mesh.auth.ok` frame sent immediately on successful inbound authentication. */
  readonly authAckRaw?: string | undefined;
  /** Optional signed notice (e.g. member revocation tombstone) sent before closing a revoked peer. */
  readonly rejectionNoticeRaw?: string | undefined;
  /** When true alongside `rejectionNoticeRaw`, immediately close the inbound socket (`1008`) after sending the notice. */
  readonly closeAfterNotice?: boolean | undefined;
}

export type InboundPeerAuthenticator = (attempt: InboundAuthAttempt) => InboundAuthDecision;

export interface OutboundAuthAttempt {
  readonly expectedPeerId: string;
  readonly raw: string;
}

export interface OutboundAuthDecision {
  readonly authenticated: boolean;
  readonly peerId?: string | undefined;
  readonly consumed: boolean;
  /** What still waits to go out over this link was said at a time that is wrong now. */
  readonly isTimeMoved?: boolean | undefined;
  /** It is that machine, and the user has disconnected this one there. */
  readonly isDisconnectedThere?: boolean | undefined;
}

export type OutboundPeerAuthenticator = (attempt: OutboundAuthAttempt) => OutboundAuthDecision;

export interface ClusterTransport {
  send(peerId: string | '*', rawEnvelope: string): void;
  onMessage(handler: (fromPeerId: string, rawEnvelope: string) => void): () => void;
  close(): void;
  setInboundAuthenticator?(authenticator: InboundPeerAuthenticator | null): void;
  setOutboundAuthenticator?(authenticator: OutboundPeerAuthenticator | null): void;
  setCanAuthenticateOutboundPeer?(checker: ((peerId: string) => boolean) | null): void;
  onPeerAuthenticated?(handler: (peerId: string) => void): () => void;
  onPeerDisconnected?(handler: (peerId: string) => void): () => void;
  /** Closes the link to that machine. Whoever opened it does so again. */
  disconnectPeer?(peerId: string): void;
  sendHandshakeFrame?(peerId: string, rawFrame: string): void;
  revokePeerAuth?(peerId: string): void;
  revokeAllPeers?(): void;
  rechallengeUnauthenticatedPeers?(): void;
  isOutboundPeer?(peerId: string): boolean;
  isOutboundPeerAuthenticated?(peerId: string): boolean;
  /** The machines that are linked now. Without this, what is sent reaches all of the group. */
  connectedPeerIds?(): readonly string[];
  /** The bytes that still wait to go out to that machine, for all machines the most of them; undefined when none is connected. */
  waitingBytes?(peerId: string | '*'): number | undefined;
}

/** Something answers at the address, but no GoodVibes that listens for other machines. */
export class OtherProgramError extends Error {}

/** The machine is there, and the user has disconnected this one there. */
export class DisconnectedThereError extends Error {
  constructor() {
    super('This machine was disconnected on the other one. To link the two again, press Connect there.');
  }
}

export interface WsMeshPeerConfig {
  readonly peerId: string;
  readonly url: string;
}

export interface WsMeshListenOptions {
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly localNodeId?: string | undefined;
}

export interface WsMeshListeningInfo {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface WsLikeSocket {
  readonly readyState: number;
  readonly bufferedAmount?: number | undefined;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (ev: { readonly data?: unknown; readonly code?: unknown }) => void): void;
}

/** `isBroken`: neither side closed the connection. The other machine may have ended in the middle of something. */
export type PeerDisconnectedHandler = (peerId: string, isBroken: boolean) => void;

export const MAX_WIRE_FRAME_BYTES = MAX_ENVELOPE_BYTES * 4; // 128 KiB hard ceiling for signed authority deltas + sealed epochs
export const MAX_PEER_WRITE_BUFFER_BYTES = 4 * 1024 * 1024; // 4 MiB hard cap per stalled/half-open peer socket
export const MAX_NEW_KEYLESS_REVOKED_MEMBERS_PER_DELTA = 16;
export const MAX_INBOUND_SOCKETS = 64;
export const MAX_UNAUTHENTICATED_INBOUND_SOCKETS = 16;
export const MAX_UNAUTHENTICATED_INBOUND_PER_IP = 4;
export const MAX_OUTBOUND_PENDING_QUEUE = 64;
export const DEFAULT_PRE_AUTH_TIMEOUT_MS = 15_000;
export const MAX_HELLO_REPLIES_PER_CONN = 5;
export const MAX_AUTH_FAILURES_PER_CONN = 5;
export const MAX_CANDIDATE_NODE_ID_LENGTH = 128;
export const MAX_FORGET_NODE_ID_LENGTH = 256;
export const MAX_WAIT_FOR_OPEN_MS = 2_147_483_647;
export const MAX_ADMISSION_FAILURE_KEYS = 1024;
export const MAX_AUTHORITY_CHUNK_PAYLOAD_BYTES = 64 * 1024;
export const MAX_AUTHORITY_CHUNKS_PER_TRANSFER = 64;
export const MAX_AUTHORITY_CHUNK_TRANSFERS = 16;
export const MAX_AUTHORITY_CHUNK_TRANSFERS_PER_SENDER = 4;
export const MAX_RETIRED_AUTHORITY_TRANSFERS = 256;
export const MAX_AUTHORITY_REASSEMBLED_BYTES =
  MAX_AUTHORITY_CHUNK_PAYLOAD_BYTES * MAX_AUTHORITY_CHUNKS_PER_TRANSFER;
export const AUTHORITY_CHUNK_TTL_MS = 60_000;
export const RETIRED_AUTHORITY_TRANSFER_TTL_MS = 2 * MAX_DATAGRAM_SKEW_MS;
export const MAX_OUTBOUND_CHALLENGES_PER_PEER = 4;
export const MAX_PRE_AUTH_CHALLENGES_PER_OUTBOUND_CONN = 10;

export const ALLOWED_AUTHORITY_SIGNED_FRAME_KEYS: ReadonlySet<string> = new Set(['kind', 'delta']);
export const ALLOWED_AUTHORITY_SIGNED_CHUNK_FRAME_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'transferId',
  'groupId',
  'senderNodeId',
  'index',
  'total',
  'sha256',
  'issuedAt',
  'dataBase64Url',
  'signature',
]);
export const ALLOWED_MESH_CHALLENGE_FRAME_KEYS: ReadonlySet<string> = new Set(['kind', 'challenge']);
export const ALLOWED_MESH_HELLO_FRAME_KEYS: ReadonlySet<string> = new Set(['kind']);

/** The answer in place of `mesh.auth.ok` to a machine that the user has disconnected here. GoodVibes up to 4.7.1 passes over it. */
export const DISCONNECTED_KIND = 'mesh.auth.disconnected';

/**
 * Wire `kind` values strictly reserved for unencrypted/Ed25519 transport control frames.
 * Symmetric application envelopes (`sendEnvelope`) MUST NEVER use these kinds.
 */
export const RESERVED_MESH_CONTROL_KINDS: ReadonlySet<string> = new Set([
  'mesh.challenge',
  'mesh.hello',
  'mesh.auth',
  'mesh.auth.ok',
  DISCONNECTED_KIND,
  'authority.signed',
  'authority.signed.chunk',
]);

export interface WsMeshTransportOptions {
  readonly preAuthTimeoutMs?: number | undefined;
  readonly nowFn?: (() => number) | undefined;
  readonly maxUnauthenticatedSockets?: number | undefined;
  readonly maxUnauthenticatedPerIp?: number | undefined;
}

export interface InboundPeerSocketData {
  readonly connId: string;
  readonly peerId: string;
  readonly remoteIp: string;
  readonly challenge: string;
  readonly connectedAt: number;
  authenticated: boolean;
  verifiedPeerId: string | null;
  helloReplies: number;
  authFailures: number;
}

export interface PersistedGroupMaterial {
  readonly groupId: string;
  readonly groupName: string;
  readonly joinKeyFingerprint: string;
  readonly joinVerifier: string;
  readonly nodeKeys: NodeKeyBundle;
  readonly keyEpochs: readonly KeyEpochEntry[];
}

export interface ClusterMemberView {
  readonly nodeId: string;
  /** What it is called, unlike any other machine that is in the group. */
  readonly label: string;
  /** What its computer is called, which others may be too. */
  readonly hostName: string;
  readonly version: string;
  readonly identityPublicPem: string;
  readonly agreementPublicPem: string;
  readonly revoked: boolean;
  readonly removedUnder?: string | undefined;
}

export interface ClusterGroupStatus {
  readonly inGroup: boolean;
  /** The name of the group this machine was in until another one removed it. */
  readonly removedFrom?: string | undefined;
  readonly nodeId: string;
  readonly label: string;
  readonly version: string;
  readonly groupId: string | null;
  readonly groupName: string | null;
  readonly keyGeneration: number;
  readonly authorityDigest: string | null;
  readonly members: readonly ClusterMemberView[];
  readonly replicatedConfigCount: number;
  readonly heldConfigEditCount: number;
  readonly synced: boolean;
  readonly elections: readonly SurfaceElectionSnapshot[];
  readonly roles: Readonly<Record<ClusterRoleName, { readonly held: boolean; readonly holder: string | null }>>;
}

export interface ClusterGroupRuntimeOptions {
  readonly db: Database;
  readonly nodeId?: string | undefined;
  readonly label?: string | undefined;
  readonly version?: string | undefined;
  readonly secretStore?: ClusterSecretStore | undefined;
  readonly clock?: ClusterClock | undefined;
  readonly transport?: ClusterTransport | undefined;
  readonly graceWindowMs?: number | undefined;
  /** The group, its machines, its settings or anything else that is signed for all of them has changed. */
  readonly onChanged?: (() => void) | undefined;
  /** Whether the user has disconnected that machine here. */
  readonly isDisconnected?: ((nodeId: string) => boolean) | undefined;
  /** The answer to a machine that connects to this one and doesn't know yet who is no longer in the group (see `removal-notices.ts`). */
  readonly farewellFor?: ((attempt: InboundAuthAttempt) => InboundAuthDecision | undefined) | undefined;
}

/** What the election has to mind about single machines (see `legacy-machines.ts`). */
export interface LeadRules {
  /** What each linked machine is told instead of this, undefined for nothing; undefined when all are told the same. */
  tells(message: ElectionMessage): ReadonlyMap<string, ElectionMessage | undefined> | undefined;
  mayLead(surfaceId: string): boolean;
  mayHandOn(surfaceId: string, nodeId: string): boolean;
  /** How much this machine counts as having to do when it is settled who leads that surface; undefined for what it has. */
  holdingsFor(surfaceId: string): number | undefined;
}

/** Why a machine is no longer in a group that it left itself. */
export const LEFT_REASON = 'left';

export const SWITCHED_OFF = 'The cluster was switched off meanwhile, or GoodVibes stopped.';

/** What tells the other machines of a group that this one has left it. */
export interface Goodbye {
  readonly groupId: string;
  readonly entries: readonly AuthorityEntry[];
  /** The key by which the others know this machine. */
  readonly privatePem: string;
}

export interface ClusterRuntimeTelemetry {
  readonly acceptedFrames: number;
  readonly rejectedFrames: number;
  readonly lastRejectionReason: string | null;
}

export const MAX_KEY_EPOCH_JUMP = 1024;
export const MAX_REVISION_JUMP = 1024;

export const ADMISSION_WINDOW_MS = 60_000;
export const ADMISSION_MAX_FAILURES = 5;
export const ADMISSION_GLOBAL_MAX_FAILURES = 20;
export const ADMISSION_GLOBAL_MAX_IN_FLIGHT = 4;
export const CANONICAL_KEY_EPOCH_ID_PATTERN = /^[1-9]\d*$/;

export const ALLOWED_PERSISTED_GROUP_MATERIAL_KEYS: ReadonlySet<string> = new Set([
  'groupId',
  'groupName',
  'joinKeyFingerprint',
  'joinVerifier',
  'nodeKeys',
  'keyEpochs',
]);

export const ALLOWED_NODE_KEY_BUNDLE_KEYS: ReadonlySet<string> = new Set([
  'identityPublicPem',
  'identityPrivatePem',
  'agreementPublicPem',
  'agreementPrivatePem',
]);

export const ALLOWED_KEY_EPOCH_ENTRY_KEYS: ReadonlySet<string> = new Set([
  'gen',
  'keyBase64Url',
  'createdAt',
  'rotatedOutAt',
  'revoked',
]);

/**
 * The random number of a machine that also wants to know what time the other one has begins with this. Those of earlier
 * versions refuse a handshake that says more than they know of.
 */
export const ASKS_THE_TIME = 't.';

/** What a machine says of its time in the signed handshake. */
export const MeshTimeSchema = z.object({
  /** What time it has. */
  ts: z.number().int().nonnegative(),
  time: ToldTimeSchema,
  /** Up to which number it has numbered its envelopes so far: one with a lower number comes from before this link. */
  sentUpTo: z.number().int().nonnegative(),
});
export type MeshTime = z.infer<typeof MeshTimeSchema>;

export const ALLOWED_MESH_AUTH_FRAME_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'groupId',
  'nodeId',
  'targetNodeId',
  'challenge',
  'clientChallenge',
  'ts',
  'time',
  'sentUpTo',
  'signature',
]);

export const ALLOWED_MESH_AUTH_OK_FRAME_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'groupId',
  'nodeId',
  'targetNodeId',
  'challenge',
  'clientChallenge',
  'ts',
  'time',
  'sentUpTo',
  'signature',
]);

