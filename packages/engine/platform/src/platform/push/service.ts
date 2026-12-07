/**
 * push/service.ts
 *
 * PushService, the seam the gateway verbs and the daemon event sources both
 * talk to. It owns the subscription store, the VAPID key custody, and the
 * delivery path, and it turns a real daemon event (an approval that needs a
 * decision) into a fan-out of encrypted pushes.
 *
 * Honest-degrade posture, end to end:
 *  - No subscriptions -> `deliver()` returns an empty receipt list; nothing is
 *    faked as sent.
 *  - A subscription whose endpoint is gone (404/410) is pruned by the delivery
 *    path and reported as `pruned`.
 *  - An approval, needs-input or completion push that reaches no registered
 *    device logs one warning naming the causes; when the cause is the daemon's
 *    own (an unreadable key pair, say) it is also recorded as a daemon receipt,
 *    so the next attached surface shows it with its recovery step.
 *  - VAPID keys are minted lazily on first real need; a daemon that never uses
 *    push never generates or stores a key.
 */

import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { deliverToAll, deliverToSubscription, type DeliveryDeps, type PushTransport } from './delivery.js';
import type { DeliveryLifetime } from '../utils/delivery-lifetime.js';
import { PushSubscriptionStore, toPublicSubscription, type PushSubscriptionStatus } from './subscription-store.js';
import { VapidManager } from './vapid.js';
import type {
  StoredPushSubscription,
  PublicPushSubscription,
  PushDeliveryReceipt,
  PushMessage,
  PushNotificationCategory,
  PushReconcileDrift,
  SubscriptionKeyMaterial,
} from './types.js';

/** Render an elapsed millisecond span as a short human phrase for a push body. */
function formatWaited(ms: number): string {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return 'under a minute';
  if (minutes === 1) return '1 minute';
  if (minutes < 60) return `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  return hours === 1 ? '1 hour' : `${hours} hours`;
}

/** The slice of the approval broker the push delivery source subscribes to. */
export interface ApprovalSource {
  subscribe(listener: (approval: ApprovalNotice) => void): () => void;
}

/** The slice of the owner inbox the question push source subscribes to. */
export interface QuestionSource {
  subscribe(listener: (item: QuestionNotice) => void): () => void;
}

/** The minimum an owner-inbox item needs to expose to become a question push. */
export interface QuestionNotice {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly title: string;
  readonly sessionId?: string | undefined;
}

/** The minimum an approval record needs to expose to become a push. */
export interface ApprovalNotice {
  readonly id: string;
  readonly status: string;
  readonly request?: { readonly tool?: string; readonly analysis?: { readonly summary?: string } } | undefined;
}

/**
 * A fleet lifecycle notice, the structural slice of a FleetEvent payload the
 * needs-input push source reacts to. Kept structural (not an import of the fleet
 * event union) so the push module stays decoupled from the runtime bus; the
 * composition root adapts `bus.onDomain('fleet', …)` into this source.
 */
export interface FleetNotice {
  readonly type: string;
  readonly nodeId: string;
  readonly label?: string | undefined;
  readonly reason?: 'approval' | 'input' | 'pick' | 'conflict' | undefined;
  readonly sessionId?: string | undefined;
  /** Node kind (agent, chain, workstream, …), the completion source's scope filter. */
  readonly kind?: string | undefined;
  /** Terminal state on a FLEET_NODE_FINISHED notice (done/failed/killed). */
  readonly state?: string | undefined;
  /** Owning parent node id when this node is a child worker (e.g. a contract's planner/unit/owner agent). */
  readonly parentId?: string | undefined;
}

/** The slice of a fleet event stream the needs-input push source subscribes to. */
export interface FleetNoticeSource {
  subscribe(listener: (notice: FleetNotice) => void): () => void;
  /**
   * The asks still waiting on a human right now. Read once when the needs-input
   * source is attached, so a block that was already waiting when the daemon
   * started keeps its escalation instead of going quiet until someone answers.
   */
  currentlyBlocked?(): readonly FleetNotice[];
}

/** Presence check: is an operator surface currently attached to this session? */
export interface NeedsInputPresence {
  isAttached(sessionId: string): boolean;
}

/**
 * How long a block may wait on a HUMAN before a device push is sent regardless
 * of attachment, and the bounded reminder cadence after that first escalation.
 * A process merely being attached (heartbeat / an open TUI) is presence, not a
 * response, only a real interaction with the ask (which clears the block:
 * FLEET_NODE_UNBLOCKED / FLEET_NODE_FINISHED) counts as a response and cancels
 * the escalation.
 */
export interface PushEscalationConfig {
  /** Grace before an unanswered block escalates to a device push (honest default ~5m). */
  readonly blockedGraceMs: number;
  /** Interval between bounded follow-up reminders after the first escalation. */
  readonly followUpIntervalMs: number;
  /** How many follow-up reminders may fire after the first escalation (0 = escalate once). */
  readonly maxFollowUps: number;
}

/** Honest defaults: escalate after 5 minutes, then at most two 5-minute reminders. */
export const DEFAULT_PUSH_ESCALATION: PushEscalationConfig = {
  blockedGraceMs: 5 * 60 * 1000,
  followUpIntervalMs: 5 * 60 * 1000,
  maxFollowUps: 2,
};

/**
 * A one-shot timer seam so escalation is deterministic under test. `schedule`
 * returns a cancel handle; the default uses `setTimeout` with `unref()` so an
 * armed escalation never keeps the daemon process alive on its own.
 */
export interface EscalationScheduler {
  schedule(fn: () => void, delayMs: number): () => void;
}

function defaultEscalationScheduler(): EscalationScheduler {
  return {
    schedule(fn, delayMs) {
      const handle = setTimeout(fn, delayMs);
      // Node/Bun: don't hold the event loop open for a pending reminder.
      (handle as unknown as { unref?: () => void }).unref?.();
      return () => clearTimeout(handle);
    },
  };
}

/**
 * How many already-pushed ids each de-dup set remembers. The oldest is
 * forgotten first, so a daemon that runs for months holds a bounded set; the
 * cost is that an ask re-published after this many newer ones may push again.
 */
export const MAX_REMEMBERED_PUSH_IDS = 4096;

function remember(seen: Set<string>, id: string): void {
  // Re-adding moves an id to the newest position.
  seen.delete(id);
  seen.add(id);
  while (seen.size > MAX_REMEMBERED_PUSH_IDS) {
    const oldest = seen.values().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
}

/** Internal record of a block that is being tracked for escalation. */
interface TrackedBlock {
  readonly nodeId: string;
  readonly sessionId?: string | undefined;
  readonly label?: string | undefined;
  readonly reason?: 'approval' | 'input' | 'pick' | 'conflict' | undefined;
  readonly blockedAt: number;
  /** True once the escalation push (regardless of attachment) has fired. */
  escalated: boolean;
  /** Bounded follow-up reminders already sent after the escalation. */
  followUpsSent: number;
  /** Cancels the currently-armed timer, if any. */
  cancel: () => void;
}

export interface PushServiceDeps {
  readonly vapid: VapidManager;
  readonly store: PushSubscriptionStore;
  /** Overridable delivery transport; production uses the built-in fetch. */
  readonly transport?: PushTransport | undefined;
  /**
   * Per-class silencing toggle, read LIVE at each event (the composition root
   * wires it to the notifications.push* config keys). Absent ⇒ every class is
   * on, the toggles exist to turn classes OFF, never as a prerequisite for
   * the fan-out to work.
   */
  readonly isCategoryEnabled?: ((category: PushNotificationCategory) => boolean) | undefined;
  /**
   * Escalation policy for blocked-too-long asks, read LIVE at each block (the
   * composition root wires it to the notifications.blockedEscalation* keys).
   * Absent ⇒ {@link DEFAULT_PUSH_ESCALATION}.
   */
  readonly escalation?: (() => PushEscalationConfig) | undefined;
  /**
   * Consecutive push-service rejections after which an endpoint is removed,
   * read LIVE per delivery (the composition root wires it to
   * `push.subscriptions.failureThreshold`, the same key the store's read filter
   * uses). Absent ⇒ the delivery module's own bound.
   */
  readonly failureThreshold?: (() => number) | undefined;
  /** Timer seam for escalation; absent ⇒ real `setTimeout`-based scheduler. */
  readonly scheduler?: EscalationScheduler | undefined;
  /**
   * The daemon's receipt store (platform/daemon/receipts.ts): a reason the
   * daemon itself cannot send pushes is recorded here once, for the next
   * surface that attaches. Absent ⇒ the warning in the log is all there is.
   */
  readonly receipts?: { record(text: string): unknown } | undefined;
  /** Clock seam so "how long has it waited" is deterministic under test. */
  readonly now?: (() => number) | undefined;
  /**
   * The sign-in users (UserAuthManager): a user deleted or no longer holding
   * the admin role loses every push endpoint it registered, since approvals and
   * owner questions are pushed to admins only. Absent: nothing is withdrawn.
   */
  readonly users?: { onAdminWithdrawn(listener: (username: string) => void): () => void } | undefined;
}

/**
 * What a push is about, as the stream frame about the same thing carries it (control-plane/event-reach.ts reads the
 * event's name and payload): a question's id, a session's id. A push that names nothing it can tell apart goes to the
 * owner in person only.
 */
export interface PushAbout {
  readonly event: string;
  readonly payload: Record<string, unknown>;
}

/**
 * Who may be told what: for the principal that registered a device, null when it may be told everything (the owner
 * in person), else whether a push about `(event, payload)` may reach it, by the rule every stream frame is sent by. Set
 * once by the daemon where it is composed (it knows its users, devices and the reach rules); unset, no device is told
 * anything (never "no rule, no check").
 */
export type PushAudience = (principalId: string) => ((event: string, payload: unknown) => boolean) | null;
let daemonPushAudience: PushAudience | undefined;
export function setPushAudience(audience: PushAudience | undefined): void {
  daemonPushAudience = audience;
}

export interface SubscribeInput {
  readonly principalId: string;
  /** Stable device identity; when present the record reconciles on it, not the endpoint. */
  readonly deviceId?: string | undefined;
  readonly endpoint: string;
  readonly keys: SubscriptionKeyMaterial;
}

/** The result a reconcile-on-open hands back: the redacted record plus what drifted. */
export interface ReconcileOutput {
  readonly subscription: PublicPushSubscription;
  readonly drift: PushReconcileDrift;
}

export class PushService {
  private readonly vapid: VapidManager;
  private readonly store: PushSubscriptionStore;
  private readonly transport?: PushTransport | undefined;
  private readonly failureThreshold?: (() => number) | undefined;
  /** Approval ids already pushed, so re-publishes (claim/approve) don't re-notify. */
  private readonly notifiedApprovals = new Set<string>();
  private readonly notifiedQuestions = new Set<string>();
  /** Fleet node ids already pushed as needs-input, cleared when they unblock/finish. */
  private readonly notifiedNeedsInput = new Set<string>();
  /** Fleet node ids already pushed as completed, a terminal state fires once. */
  private readonly notifiedCompletions = new Set<string>();
  /** Blocks under escalation tracking, keyed by node id; cleared on response. */
  private readonly trackedBlocks = new Map<string, TrackedBlock>();
  private readonly isCategoryEnabled: (category: PushNotificationCategory) => boolean;
  private readonly escalationConfig: () => PushEscalationConfig;
  private readonly scheduler: EscalationScheduler;
  private readonly now: () => number;
  private readonly receipts?: { record(text: string): unknown } | undefined;
  /** The daemon-side cause last recorded as a receipt, so a repeat is not recorded again. */
  private recordedNotSent: string | null = null;

  constructor(deps: PushServiceDeps) {
    this.vapid = deps.vapid;
    this.store = deps.store;
    this.transport = deps.transport;
    this.failureThreshold = deps.failureThreshold;
    this.isCategoryEnabled = deps.isCategoryEnabled ?? ((): boolean => true);
    this.escalationConfig = deps.escalation ?? ((): PushEscalationConfig => DEFAULT_PUSH_ESCALATION);
    this.scheduler = deps.scheduler ?? defaultEscalationScheduler();
    this.now = deps.now ?? Date.now;
    this.receipts = deps.receipts;
    this.stopWatchingUsers = deps.users?.onAdminWithdrawn((username) => {
      void this.store.revokePrincipal(username, 'the account that registered it was deleted or no longer holds the admin role')
        .then((removed) => {
          if (removed > 0) logger.info('Push endpoints of a user who lost admin access were removed', { principalId: username, removed });
        }, (error: unknown) => {
          logger.warn('The push endpoints of a user who lost admin access could not be removed', { principalId: username, error: summarizeError(error) });
        });
    }) ?? null;
  }

  /** Ends the subscription to users losing admin access. */
  private readonly stopWatchingUsers: (() => void) | null;

  /** The public VAPID key clients subscribe with. */
  getPublicKey(): Promise<string> {
    return this.vapid.getPublicKey();
  }

  async subscribe(input: SubscribeInput): Promise<PublicPushSubscription> {
    const record = await this.store.register(input);
    return toPublicSubscription(record);
  }

  /**
   * Reconcile-on-open: store the client's CURRENT endpoint/keys for its device
   * identity, healing a stale record in place, and report what drifted so the
   * client learns whether the daemon had held an out-of-date endpoint.
   */
  async reconcile(input: SubscribeInput): Promise<ReconcileOutput> {
    const { record, drift } = await this.store.reconcile(input);
    return { subscription: toPublicSubscription(record), drift };
  }

  listSubscriptions(principalId: string): Promise<PublicPushSubscription[]> {
    return this.store.listPublic(principalId);
  }

  /** The principal's devices and the latest removal among them (`push.subscriptions.list`). */
  status(principalId: string): Promise<PushSubscriptionStatus> {
    return this.store.status(principalId);
  }

  /** Delete a subscription for a principal. False when the id was already absent. */
  unsubscribe(id: string, principalId: string): Promise<boolean> {
    return this.store.remove(id, principalId);
  }

  /**
   * Send a test push to one of the principal's subscriptions and return the
   * honest receipt (delivered / pruned / failed). Returns null when the id is
   * not a subscription owned by this principal, so the verb can 404.
   */
  async verify(id: string, principalId: string, lifetime: DeliveryLifetime = {}): Promise<PushDeliveryReceipt | null> {
    const record = await this.store.get(id);
    if (!record || record.principalId !== principalId) return null;
    return deliverToSubscription(
      record,
      {
        title: 'GoodVibes test notification',
        body: 'Browser push is wired up and working.',
        urgency: 'normal',
      },
      this.deliveryDeps(),
      lifetime,
    );
  }

  /** Fan a message about nothing named out: to the owner's own devices only (who may be told what, `PushAudience`). */
  deliver(message: PushMessage, lifetime: DeliveryLifetime = {}): Promise<PushDeliveryReceipt[]> {
    const audience = daemonPushAudience;
    return deliverToAll(message, { ...this.deliveryDeps(), recipients: (subscription) => audience?.(subscription.principalId) === null }, lifetime);
  }

  /**
   * Release every escalation timer this service has armed.
   *
   * A blocked ask arms a grace timer (honest default ~5 minutes) and each
   * escalation arms the next reminder, so at any moment the service holds one
   * live timer per outstanding block. The only way to cancel one was to answer
   * the ask or to inject a scheduler seam, which meant a daemon shutting down
   * with blocked asks outstanding had no way at all to put them down, the
   * production scheduler's `unref()` keeps them off the event loop but does
   * nothing about a graph that is meant to be finished with.
   *
   * The tracked blocks go too: after this the service is not tracking anything,
   * so a stale escalation cannot fire against a torn-down graph. Idempotent.
   */
  dispose(): void {
    this.stopWatchingUsers?.();
    for (const block of this.trackedBlocks.values()) {
      block.cancel();
    }
    this.trackedBlocks.clear();
  }

  /**
   * Fan an event's push out without holding the event up, and say so when it
   * reached no device: one warning per fan-out naming the distinct causes, and
   * a daemon receipt the first time the daemon itself is the cause. A fan-out
   * with no registered device is not a failure (push was never turned on).
   */
  private announce(event: string, context: Record<string, string>, message: PushMessage, about: PushAbout): void {
    // The daemon's own reason this fan-out could not send, held by this fan-out
    // alone so a concurrent one can neither take nor clear it.
    let notSent: string | null = null;
    // Only the devices of people who may see what it is about (the rule every stream frame is sent by): decided once per
    // registering principal for this fan-out.
    const audience = daemonPushAudience;
    const decided = new Map<string, boolean>();
    const recipients = (subscription: StoredPushSubscription): boolean => {
      let may = decided.get(subscription.principalId);
      if (may === undefined) {
        const reach = audience?.(subscription.principalId);
        may = audience !== undefined && (reach === null || reach?.(about.event, about.payload) === true);
        decided.set(subscription.principalId, may);
      }
      return may;
    };
    void deliverToAll(message, { ...this.deliveryDeps((reason) => { notSent = reason; }), recipients }, {}).then(
      (receipts) => this.reportReach(event, context, receipts, notSent),
      (error) => {
        logger.warn(`PushService: ${event} fan-out failed`, {
          ...context,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
  }

  private reportReach(event: string, context: Record<string, string>, receipts: readonly PushDeliveryReceipt[], cause: string | null): void {
    if (receipts.length === 0) return;
    if (receipts.some((receipt) => receipt.outcome === 'delivered')) {
      this.recordedNotSent = null;
      return;
    }
    const causes = [...new Set(receipts.flatMap((receipt) => (receipt.detail ? [receipt.detail] : [receipt.outcome])))];
    logger.warn(`PushService: the ${event} push reached no device`, { ...context, devices: receipts.length, causes });
    if (cause === null || cause === this.recordedNotSent) return;
    this.recordedNotSent = cause;
    try {
      this.receipts?.record(`push notifications are not reaching any device: ${cause}`);
    } catch (error) {
      logger.warn('PushService: the push failure could not be recorded as a receipt', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Delivery dependencies with the bounded-failure threshold read live. */
  private deliveryDeps(onNotSent?: (reason: string) => void): DeliveryDeps {
    const threshold = this.failureThreshold?.();
    return {
      vapid: this.vapid,
      store: this.store,
      transport: this.transport,
      ...(onNotSent ? { onNotSent } : {}),
      ...(typeof threshold === 'number' ? { failureThreshold: threshold } : {}),
    };
  }

  /**
   * Wire a real event source: when an approval is created (status `pending`),
   * push it to every registered device. Later re-publishes of the same approval
   * (claimed/approved/denied) do not re-notify. Returns an unsubscribe handle.
   */
  attachApprovalSource(source: ApprovalSource): () => void {
    return source.subscribe((approval) => {
      if (approval.status !== 'pending') return;
      if (!this.isCategoryEnabled('approval')) return;
      if (this.notifiedApprovals.has(approval.id)) return;
      remember(this.notifiedApprovals, approval.id);
      const tool = approval.request?.tool ?? 'a tool';
      const summary = approval.request?.analysis?.summary ?? 'A pending action needs your decision.';
      // An approval must never wait on a push.
      this.announce('approval', { approvalId: approval.id }, {
        title: 'Approval required',
        body: `${tool}: ${summary}`,
        data: { kind: 'approval', approvalId: approval.id },
        urgency: 'high',
      }, { event: 'approval-update', payload: { approvalId: approval.id } });
    });
  }

  /**
   * Wire the owner inbox: when an agent leaves the owner a question (an open
   * `question` item), push it once to every registered device under the
   * needs-input category. Answers and withdrawals do not notify.
   */
  attachQuestionSource(source: QuestionSource): () => void {
    return source.subscribe((item) => {
      if (item.kind !== 'question' || item.status !== 'open') return;
      if (!this.isCategoryEnabled('needs-input')) return;
      if (this.notifiedQuestions.has(item.id)) return;
      remember(this.notifiedQuestions, item.id);
      this.announce('needs-input', { questionId: item.id }, {
        title: 'Question for you',
        body: item.title,
        data: { kind: 'needs-input', ...(item.sessionId ? { sessionId: item.sessionId } : {}) },
        urgency: 'normal',
        // A question left for the owner is theirs alone, as their inbox's frames are.
      }, { event: 'owner-inbox-update', payload: { id: item.id } });
    });
  }

  /**
   * Wire the fleet needs-input source: when a fleet node becomes blocked on the
   * operator (a FLEET_NODE_BLOCKED_ON_USER notice), push a 'needs-input'
   * notification carrying the session/node deep-link reference.
   *
   * The FIRST push is SUPPRESSED when an operator surface is already attached to
   * that node's session (presence), someone is looking, so an immediate device
   * push would be noise. But presence is process-liveness, not a human answer:
   * an attached-but-idle desk (an open TUI, a heartbeat) never counts as a
   * response. So every block is also TRACKED, and if it is still outstanding
   * after the configured grace (honest default ~5m) with no HUMAN response, an
   * escalation push fires REGARDLESS of attachment, followed by a bounded,
   * configurable set of reminders. A real interaction with the ask clears the
   * block (FLEET_NODE_UNBLOCKED / FLEET_NODE_FINISHED), which cancels the
   * escalation, an answered ask never escalates.
   *
   * A node's notice is de-duped by node id until it unblocks or finishes, so a
   * later re-block re-notifies. Returns an unsubscribe handle.
   */
  attachFleetNeedsInputSource(source: FleetNoticeSource, presence?: NeedsInputPresence): () => void {
    const unsubscribe = source.subscribe((notice) => {
      if (notice.type === 'FLEET_NODE_UNBLOCKED' || notice.type === 'FLEET_NODE_FINISHED') {
        // A cleared block is the human-response (or terminal) signal: stop any
        // armed escalation and forget the ask so a genuine re-block re-notifies.
        this.notifiedNeedsInput.delete(notice.nodeId);
        this.trackedBlocks.get(notice.nodeId)?.cancel();
        this.trackedBlocks.delete(notice.nodeId);
        return;
      }
      if (notice.type !== 'FLEET_NODE_BLOCKED_ON_USER') return;
      if (!this.isCategoryEnabled('needs-input')) return;
      if (this.notifiedNeedsInput.has(notice.nodeId) || this.trackedBlocks.has(notice.nodeId)) return;

      const attached = Boolean(notice.sessionId && presence?.isAttached(notice.sessionId));
      // Presence suppression applies only to the IMMEDIATE push. Not marked
      // notified when suppressed, so a detach-then-re-block still notifies.
      if (!attached) {
        remember(this.notifiedNeedsInput, notice.nodeId);
        this.sendNeedsInput(notice, false);
      }

      // Track the block for escalation whether or not the immediate push fired:
      // an unattended block that goes unseen still earns its bounded reminders,
      // and an attended one escalates past presence once the grace elapses.
      this.trackBlock(notice, presence);
    });
    // Escalation timers live in memory only: asks already waiting when this
    // source is attached (a daemon restart) are tracked again, without a fresh
    // immediate push, so an unanswered ask keeps earning its reminders.
    for (const notice of source.currentlyBlocked?.() ?? []) {
      if (notice.type !== 'FLEET_NODE_BLOCKED_ON_USER') continue;
      if (this.trackedBlocks.has(notice.nodeId)) continue;
      this.trackBlock(notice, presence);
    }
    return unsubscribe;
  }

  private trackBlock(notice: FleetNotice, presence?: NeedsInputPresence): void {
    const block: TrackedBlock = {
      nodeId: notice.nodeId,
      sessionId: notice.sessionId,
      label: notice.label,
      reason: notice.reason,
      blockedAt: this.now(),
      escalated: false,
      followUpsSent: 0,
      cancel: () => {},
    };
    this.trackedBlocks.set(notice.nodeId, block);
    this.armEscalation(block, presence);
  }

  /** Arm the next escalation/reminder timer for a tracked block. */
  private armEscalation(block: TrackedBlock, presence?: NeedsInputPresence): void {
    const config = this.escalationConfig();
    const delayMs = block.escalated ? config.followUpIntervalMs : config.blockedGraceMs;
    block.cancel = this.scheduler.schedule(() => {
      // Still tracked? A response would have deleted it and cancelled us.
      if (this.trackedBlocks.get(block.nodeId) !== block) return;
      if (!this.isCategoryEnabled('needs-input')) {
        // Class was silenced after arming: stop escalating, keep no timer.
        this.trackedBlocks.delete(block.nodeId);
        return;
      }
      const waitedMs = this.now() - block.blockedAt;
      this.sendNeedsInput(
        { type: 'FLEET_NODE_BLOCKED_ON_USER', nodeId: block.nodeId, label: block.label, reason: block.reason, sessionId: block.sessionId },
        true,
        waitedMs,
      );
      remember(this.notifiedNeedsInput, block.nodeId);
      if (!block.escalated) {
        block.escalated = true;
      } else {
        block.followUpsSent += 1;
      }
      if (block.followUpsSent >= config.maxFollowUps) {
        // Bounded: the escalation plus its allowed reminders are spent.
        this.trackedBlocks.delete(block.nodeId);
        return;
      }
      this.armEscalation(block, presence);
    }, delayMs);
  }

  /** Compose and fire one needs-input push (immediate or escalated). */
  private sendNeedsInput(notice: FleetNotice, escalated: boolean, waitedMs?: number): void {
    const label = notice.label ?? 'A background task';
    // One waiting-on-human class, four honest phrasings, a ready best-of-N
    // pick and a merge conflict push through the SAME source as approvals.
    const reason = notice.reason === 'approval'
      ? 'needs your approval'
      : notice.reason === 'pick'
        ? 'has a best-of-N pick ready for you'
        : notice.reason === 'conflict'
          ? 'has a merge conflict waiting on you'
          : 'needs your input';
    const body = escalated
      ? `${label} has been waiting ${formatWaited(waitedMs ?? 0)} and still ${reason}.`
      : `${label} ${reason}.`;
    this.announce('needs-input', { nodeId: notice.nodeId }, {
      title: escalated ? 'Still waiting on you' : 'Input needed',
      body,
      data: {
        kind: 'needs-input',
        ...(notice.sessionId ? { sessionId: notice.sessionId } : {}),
        nodeId: notice.nodeId,
        ...(escalated ? { escalated: true } : {}),
      },
      urgency: 'high',
      // About its session (a node of no session is the owner's alone).
    }, { event: 'fleet', payload: notice.sessionId ? { sessionId: notice.sessionId } : {} });
  }

  /**
   * Wire the completion source: a tracked run reaching a terminal state (a
   * FLEET_NODE_FINISHED notice) pushes a 'completion' notification to every
   * paired target, by DEFAULT, with zero configuration; the
   * notifications.pushCompletion toggle exists only to silence the class.
   * Scoped to run-level kinds (agent/contract/workflow/automation-job) so a
   * contract finishing does not also fan out one push per group or unit
   * child; the FINISHED event itself fires only on an OBSERVED terminal
   * transition (emit-bridge honesty), so nothing is inferred. One push per
   * node id. Returns an unsubscribe handle.
   */
  attachCompletionSource(source: FleetNoticeSource): () => void {
    const RUN_KINDS = new Set(['agent', 'contract', 'workflow', 'automation-job']);
    return source.subscribe((notice) => {
      if (notice.type !== 'FLEET_NODE_FINISHED') return;
      if (notice.kind !== undefined && !RUN_KINDS.has(notice.kind)) return;
      // Child workers (contract planner/owner/unit agents, nested sub-agents)
      // report completion through their owning top-level run instead of fanning
      // out one desktop push per worker.
      if (notice.parentId !== undefined) return;
      if (!this.isCategoryEnabled('completion')) return;
      if (this.notifiedCompletions.has(notice.nodeId)) return;
      remember(this.notifiedCompletions, notice.nodeId);
      const label = notice.label ?? 'A tracked run';
      const outcome = notice.state === 'done'
        ? 'completed'
        : notice.state === 'failed'
          ? 'failed'
          : notice.state === 'killed'
            ? 'was killed'
            : 'finished';
      this.announce('completion', { nodeId: notice.nodeId }, {
        title: notice.state === 'done' ? 'Run completed' : 'Run finished',
        body: `${label} ${outcome}.`,
        data: {
          kind: 'completion',
          ...(notice.sessionId ? { sessionId: notice.sessionId } : {}),
          nodeId: notice.nodeId,
        },
        urgency: 'normal',
      }, { event: 'fleet', payload: notice.sessionId ? { sessionId: notice.sessionId } : {} });
    });
  }
}
