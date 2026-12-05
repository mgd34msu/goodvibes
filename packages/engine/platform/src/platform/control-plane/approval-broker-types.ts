import type { RememberTier } from '../permissions/approval-rules.js';
import type { PermissionPromptRequest, PermissionRequestHandler } from '../permissions/prompt.js';
import type { OwnerApprovalGuard } from './approval-broker-owner.js';
import type { SharedApprovalDecision } from './approval-disposition.js';
import type {
  ApprovalCause,
  ApprovalReading,
  ApprovalRequester,
  ApprovalViewer,
  TransitionOutcome,
  TransitionRequest,
  approvalRefusal,
} from './approval-lifecycle.js';
import type { ControlPlaneSurfaceMessage } from './types.js';

/**
 * `claimed` is advisory: it records who said they are handling an ask so other
 * surfaces can show it, and gates nothing. Any participant may still approve,
 * deny or cancel a claimed ask, and a later claim replaces `claimedBy`.
 */
export type SharedApprovalStatus = 'pending' | 'claimed' | 'approved' | 'denied' | 'cancelled' | 'expired';

export interface SharedApprovalAuditRecord {
  readonly id: string;
  readonly action: 'created' | 'claimed' | 'approved' | 'denied' | 'cancelled' | 'expired' | 'updated';
  readonly actor: string;
  readonly actorSurface?: string | undefined;
  /** The node the actor reached; absent for the broker's own moves (they happen on the home node). */
  readonly actorNode?: string | undefined;
  readonly createdAt: number;
  readonly note?: string | undefined;
  /** The request id of a claim or cancel relayed from another node: a resend of it is recognised as already applied. */
  readonly relayRequestId?: string | undefined;
}

export interface SharedApprovalRecord {
  readonly id: string;
  readonly callId: string;
  readonly sessionId?: string | undefined;
  readonly routeId?: string | undefined;
  readonly status: SharedApprovalStatus;
  readonly request: PermissionPromptRequest;
  /** Deny-only durable marker; approval also requires an ephemeral host capability. */
  readonly requiresOwnerDecision?: true | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
  /**
   * 1 when raised, +1 on every change of what can be decided (a claim, a
   * decision, an end). An action presents the revision it read
   * (`expectedRevision`). A note about the ask (a prompt that could not be
   * delivered, a remote run's report) or a raiser's hold does not move it.
   */
  readonly revision: number;
  /** 1 when raised, +1 on every write of the record, notes and holds included: what update frames are ordered by. */
  readonly sequence: number;
  /** The node whose broker owns this record and decides it: the daemon's cluster node id, `local` outside a daemon. */
  readonly homeNode: string;
  /** Who waits for the answer; what the reading's receipt is read from. */
  readonly requester: ApprovalRequester;
  /** Why it ended when no decision ended it (cancelled, expired), or that a remembered rule settled it. */
  readonly cause?: ApprovalCause | undefined;
  readonly claimedBy?: string | undefined;
  readonly claimedAt?: number | undefined;
  readonly resolvedAt?: number | undefined;
  readonly resolvedBy?: string | undefined;
  readonly decision?: SharedApprovalDecision | undefined;
  /**
   * When this ask stops waiting, for asks that were given a timeout.
   *
   * PERSISTED deliberately: the expiry timer is in memory and rebuilt empty on
   * start, so the deadline on the record is what lets `start()` re-arm it, or
   * expire it at once when the deadline passed while the process was down.
   */
  readonly expiresAt?: number | undefined;
  readonly metadata: Record<string, unknown>;
  readonly audit: readonly SharedApprovalAuditRecord[];
}

export interface RequestSharedApprovalInput {
  readonly request: PermissionPromptRequest;
  /** In-process consumer lifetime only; never persisted in request or metadata. */
  readonly signal?: AbortSignal | undefined;
  readonly sessionId?: string | undefined;
  readonly routeId?: string | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
  readonly localPrompt?: PermissionRequestHandler | undefined;
  /** Host-only guard; never reconstructed from metadata or accepted over the wire. */
  readonly requireOwnerDecision?: OwnerApprovalGuard | undefined;
  readonly timeoutMs?: number | undefined;
  /**
   * Which surface the local prompt belongs to, for the audit trail. Defaults
   * to the terminal app ('tui'/'tui-local') for callers that do not say.
   */
  readonly localPromptSurface?: string | undefined;
  readonly localPromptActor?: string | undefined;
  /**
   * The asker reads the record itself (`record-reader`): a call `capabilities.run` put to the owner, whose caller reads
   * what came of it by the approval's id. Such an ask stays open across a daemon restart, where an in-process one is
   * cancelled, so the owner's answer still reaches the call.
   */
  readonly readsRecord?: true | undefined;
  /** A wire raiser's process on this machine (`<pid>:<start>`, from its checked registration): its hold ends with it. */
  readonly holdProcess?: string | undefined;
}

/** What the approvals port needs of the cross-node relay (approval-relay.ts implements it). */
export interface ApprovalRelayPort {
  remote(): readonly SharedApprovalRecord[];
  get(node: string, id: string): SharedApprovalRecord | null;
  reachable(node: string): boolean;
  forward(node: string, id: string, input: {
    readonly action: 'claim' | 'approve' | 'deny' | 'amend' | 'cancel';
    readonly expectedRevision: number;
    readonly reason?: string | undefined;
    readonly note?: string | undefined;
    readonly selectedHunks?: readonly number[] | undefined;
    /** An approve that keeps its answer: the owning node saves the rule before it records the approval. */
    readonly remember?: boolean | undefined;
    readonly rememberTier?: RememberTier | undefined;
  }, viewer: ApprovalViewer): Promise<TransitionOutcome & { readonly reading: ApprovalReading | null }>;
}

/** Who acts on an approval, and the revision of the record they acted on. */
export interface ApprovalActionInput {
  readonly actor: string;
  readonly actorSurface?: string | undefined;
  /** The node the actor reached; the home node when absent. */
  readonly actorNode?: string | undefined;
  readonly note?: string | undefined;
  /**
   * The revision of the record the caller showed or read. Required of every
   * caller; `undefined` only for the broker's own timer, signal, restart and
   * local-prompt paths.
   */
  readonly expectedRevision: number | undefined;
  /** A claim or cancel relayed from another node: its request id, kept on the audit entry the action writes. */
  readonly relayRequestId?: string | undefined;
}

/** The words a settled approval keeps, as shown when it was decided (ApprovalBroker #keepWording). */
export interface SettledApprovalWording {
  readonly title: string;
  readonly question: string;
  readonly subject?: { readonly kind: 'command' | 'paths' | 'urls' | 'text' | 'money'; readonly lines: readonly string[] } | undefined;
  readonly consequence?: string | undefined;
}

/** A change an approval puts in effect when approved (onApproved), and the name its refusals give it. */
export interface ApprovedChange {
  readonly run: () => unknown | Promise<unknown>;
  readonly handler: string;
}

/** Steps one answer runs inside its write unit, before the record is written. */
export interface CommitSteps {
  /** Saves the rule an answer remembers. */
  readonly keep?: (() => Promise<void>) | undefined;
  /** Puts an approved change in effect (onApproved). */
  readonly effect?: ApprovedChange | undefined;
  /** Stamped on the audit entry the transition writes. */
  readonly relayRequestId?: string | undefined;
}

export type ApprovalListener = (approval: SharedApprovalRecord) => void;
export type ApprovalPublisher = {
  publishEvent(event: string, payload: unknown): void;
  publishSurfaceMessage(message: Omit<ControlPlaneSurfaceMessage, 'id' | 'createdAt'>): void;
};

/** A transition the unit decided to apply, with what the waiters and the caller get afterwards. */
export interface PlannedTransition {
  readonly request: TransitionRequest;
  readonly current: SharedApprovalRecord | null;
  readonly next?: SharedApprovalRecord | undefined;
  /** Set when the caller's action was not applied as asked (the record may still have moved, e.g. expired). */
  readonly refusal?: ReturnType<typeof approvalRefusal> | undefined;
  readonly withheldAnswer?: string | undefined;
  /** The owner proof's check, run before and after the write. */
  readonly ownerCheck?: (() => void) | undefined;
}
