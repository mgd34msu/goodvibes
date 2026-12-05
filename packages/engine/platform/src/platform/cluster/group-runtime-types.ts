import type { AnyAuthorityEntry, AuthorityDraft } from './authority-record.js';
import type { AuthorityRecordFile } from './authority-record-file.js';
import type { ReplicatedConfigStore } from './config-replication.js';
import type { ClusterGroupSettings } from './group-settings.js';
import type { ClusterSecretStore } from './group-store.js';
import type { ClusterClock, ClusterElectionTiming, ClusterLogger, ClusterSurfaceHolding, ClusterTransport } from './types.js';

/** A group seen on the network that this node is not a member of. */
export interface DiscoveredGroup {
  readonly groupId: string;
  readonly displayName: string;
  readonly nodeCount: number;
  readonly version: string;
  readonly lastSeenAt: number;
}

/**
 * One surface this node consumes, and why.
 *
 * The per-surface election establishes this, so the shape is defined alongside
 * the rest of the election's types and re-exported here under the name the
 * group layer has always used for it.
 */
export type SurfaceHolding = ClusterSurfaceHolding;

export interface ClusterGroupRuntimeOptions {
  readonly settings: ClusterGroupSettings;
  readonly transport: ClusterTransport;
  readonly secrets: ClusterSecretStore;
  readonly stateDirectory: string;
  readonly nodeId: string;
  /** Label for THIS machine in the roster. Never defaulted to a hostname. */
  readonly nodeDisplayName: string;
  readonly version: string;
  readonly clock: ClusterClock;
  readonly logger: ClusterLogger;
  /**
   * Which surfaces this node currently consumes, and why.
   *
   * Supplied by the per-surface election layer, which owns that fact. Absent
   * means `cluster status` reports that the information is not available rather
   * than reporting an empty list as though the node held nothing.
   */
  readonly surfaceHoldings?: (() => readonly SurfaceHolding[]) | undefined;
  /**
   * The election timing in force on this machine, from the settings the
   * election runs with. Absent means `cluster status` reports it as not
   * available rather than showing the stored values as though they ran.
   */
  readonly electionTiming?: (() => ClusterElectionTiming) | undefined;
  /** The config this machine reads and writes. Absent disables replication. */
  readonly config?: ReplicatedConfigStore | undefined;
  /**
   * The authority record this daemon home answers credentials from. Group
   * membership and key generations are entries of it. Absent (an embedder
   * or a test that passes none): a record of the group layer's own, in the
   * cluster state directory.
   */
  readonly authorityRecord?: AuthorityRecordFile | undefined;
  /**
   * The record says the group removed this machine (another member wrote its
   * revocation). The composition root drops the membership and reports it;
   * called again on later passes until it has.
   */
  readonly onRemovedFromGroup?: (() => void) | undefined;
  /**
   * When a 3.5.0 daemon put back on this machine last wrote the group's settings after the upgrade: the shared settings
   * it changed in that run are marked the owner's once (config-replication.ts `noteOlderReleaseRun`).
   */
  readonly olderReleaseRanAt?: number | undefined;
}

/** How a membership is put into the authority record when it is adopted. */
export type MembershipRecordStep =
  /** A group created here: its first entries, written by this machine. */
  | { readonly kind: 'issue'; readonly drafts: readonly AuthorityDraft[] }
  /** A group joined or re-entered: the entries a member granted, merged in. */
  | { readonly kind: 'absorb'; readonly entries: readonly AnyAuthorityEntry[] };

/** What one rotation produced. */
export interface RotationResult {
  readonly generation: number;
}

/**
 * A removal's replacement join key, minted before the removal is recorded, and
 * the fingerprint of the join key the removed machine still holds.
 */
export interface RevocationPlan {
  readonly join: { readonly joinKey: string; readonly joinVerifier: string };
  /** Recorded on the removal record: a join with this key never re-admits the removed machine. */
  readonly removedUnder: string;
}

/** Membership as `cluster status` reports it. */
export type GroupMembershipState = 'no-group' | 'member' | 'unreadable-key-material';

/**
 * A key material write was refused and the store still holds the previous
 * material, so this machine keeps using it. The write is tried again by the
 * work that wanted it (the next housekeeping pass, the next rotation check, a
 * resent announcement); the cause is logged once when the failures start.
 */
export class GroupKeyNotSavedError extends Error {
  override readonly name = 'GroupKeyNotSavedError';
  constructor(cause: string) {
    super(`the group key could not be saved (${cause}); this machine keeps using the key it already holds`);
  }
}
