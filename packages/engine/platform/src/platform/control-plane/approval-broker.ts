import type { AskPresentation } from '../permissions/ask-presentation.js';
import { awaitPermission } from '../permissions/cancellation.js';
import { WITHHELD_PROMPT_ANSWER, type PermissionPromptDecision, type PermissionPromptRequest } from '../permissions/prompt.js';
import { toolAskWords } from '../permissions/tool-ask-words.js';
import type { UserPermissionRuleStore } from '../permissions/user-rule-store.js';
import type { RecordLog } from '../state/record-log.js';
import { StoreWriteQueue } from '../state/store-write-queue.js';
import { logger } from '../utils/logger.js';
import { processEnded, processNumberOf } from '../utils/process-identity.js';
import { contentDigest } from '../utils/target-ref.js';
import {
  actorOf,
  approvalCoalesceKey,
  approvalLogPath,
  BROKER_ACTOR,
  buildAudit,
  failureText,
  LOCAL_APPROVAL_NODE,
  raisedOverWire,
  sortApprovals,
} from './approval-broker-codec.js';
import { commitApprovalTransitions } from './approval-broker-commit.js';
import {
  OwnerApprovalAuthority,
  type OwnerApprovalGuard,
  type OwnerApprovalProof,
  type RaisedOwnerApproval,
  type ResolveSharedApprovalInput,
} from './approval-broker-owner.js';
import type { PendingApprovalEntry, RaisedApproval } from './approval-broker-raise.js';
import {
  appendApprovalRecords,
  loadApprovalLog,
  pruneTerminalApprovals,
} from './approval-broker-storage.js';
import {
  approvedChangeScope,
  buildApprovalPresentation,
  buildRememberedRule,
  buildShownApprovalRecord,
  OwnerDecisionStaleError,
  publishApprovalUpdate,
  refuseInsideApprovedChange,
  sweepRememberedApprovals,
  type ApprovalPresenterFn,
  type AskerNameResolverFn,
} from './approval-broker-transitions.js';
import type {
  ApprovalActionInput,
  ApprovalListener,
  ApprovalPublisher,
  ApprovalRelayPort,
  ApprovedChange,
  CommitSteps,
  RequestSharedApprovalInput,
  SharedApprovalRecord,
} from './approval-broker-types.js';
import {
  assertExplicitApprovalDisposition,
  ordinaryApprovalDecision,
  type SharedApprovalDecision,
} from './approval-disposition.js';
import { resolveApprovalHunkSelection } from './approval-hunk-apply.js';
import {
  isOpenApprovalStatus,
  type ApprovalCause,
  type ApprovalTransition,
  type TransitionOutcome,
  type TransitionRequest,
} from './approval-lifecycle.js';

export {
  isSettledWording,
  LOCAL_APPROVAL_NODE,
  settledPresentation,
} from './approval-broker-codec.js';
export type {
  ApprovalActionInput,
  ApprovalRelayPort,
  RequestSharedApprovalInput,
  SettledApprovalWording,
  SharedApprovalAuditRecord,
  SharedApprovalRecord,
  SharedApprovalStatus,
} from './approval-broker-types.js';

const WITHHELD_ANSWER = WITHHELD_PROMPT_ANSWER;

export class ApprovalBroker {
  /**
   * The approvals log: one line per change of one record (the record as
   * stored), appended and synced in one write; the newest line per id is the
   * record. Opened on first load.
   */
  private log: RecordLog<Record<string, unknown>> | null = null;
  private readonly logPath: string;
  /** Deny-direction records applied in memory after a failed write: written ahead of the next record. */
  readonly #unsaved = new Set<string>();
  private readonly approvals = new Map<string, SharedApprovalRecord>();
  private readonly pendingResolvers = new Map<string, PendingApprovalEntry>();
  /** Raises being written, by coalesce key: an identical raise waits for the first one's write instead of making its own record. */
  private readonly raising = new Map<string, Promise<void>>();
  readonly #ownerApprovals = new OwnerApprovalAuthority();
  /** What an approval puts in effect when approved, run inside the answer (onApproved). */
  readonly #approvedEffects = new Map<string, ApprovedChange>();
  private readonly listeners = new Set<ApprovalListener>();
  /** Every write runs one at a time, in call order; each transition is checked and written inside one unit. */
  private readonly writes = new StoreWriteQueue();
  private publisher: ApprovalPublisher | null = null;
  private loaded = false;
  /** One load at a time: a second early caller must not clear a map the first already filled. */
  private loading: Promise<void> | null = null;
  /** Names the store in a notice about a record that cannot be read. */
  private readonly storeFile: string;
  #homeNode: string | (() => string);
  /** Words each ask with the host's facts (permissions/ask-facts-host.ts); set by the composition that has them. */
  #presenter: ApprovalPresenterFn | null = null;
  /** An open question's asker as called now (useAskerNames); null: the name kept at ask time. */
  #askerName: AskerNameResolverFn | null = null;
  /** Where a remembered answer's rule is kept, inside the answer (keepRememberedRulesIn). */
  #ruleStore: Pick<UserPermissionRuleStore, 'remember'> | undefined;
  /** Other nodes' approvals, read and decided through the group (approval-relay.ts); null outside a group. */
  #relay: ApprovalRelayPort | null = null;

  constructor(
    options: {
      /** Where approvals are kept: a `.jsonl` log (a `.json` name is read as the `.jsonl` beside it). */
      readonly storePath: string;
      /** This broker's node: the daemon's cluster node id (read on first raise), `local` elsewhere. */
      readonly nodeId?: string | (() => string) | undefined;
    },
  ) {
    if (!options.storePath) throw new Error('ApprovalBroker requires a storePath.');
    this.logPath = approvalLogPath(options.storePath);
    this.storeFile = this.logPath;
    this.#homeNode = options.nodeId ?? LOCAL_APPROVAL_NODE;
  }

  /** The node that owns this broker's records. Resolved once, when first asked. */
  get homeNode(): string {
    if (typeof this.#homeNode === 'function') {
      try {
        this.#homeNode = this.#homeNode();
      } catch (error) {
        logger.warn('This node\'s id could not be read; approvals are recorded as local', { error: failureText(error) });
        this.#homeNode = LOCAL_APPROVAL_NODE;
      }
    }
    return this.#homeNode;
  }

  /** The daemon wires the cross-node relay when it is in a group; the approvals port reads it. */
  useRelay(relay: ApprovalRelayPort | null): void {
    this.#relay = relay;
  }

  get relay(): ApprovalRelayPort | null {
    return this.#relay;
  }

  /** The daemon names its cluster node once it is composed, before anything is raised. */
  useHomeNode(nodeId: string | (() => string)): void {
    this.#homeNode = nodeId;
  }

  subscribe(listener: ApprovalListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setPublisher(publisher: ApprovalPublisher | null): void {
    this.publisher = publisher;
  }

  /** The gateway this broker publishes on; the owner inbox built over it publishes its own items there too. */
  get eventPublisher(): Pick<ApprovalPublisher, 'publishEvent'> | null {
    return this.publisher;
  }

  async start(): Promise<void> {
    if (this.loaded) return;
    this.loading ??= this.load().catch((error: unknown) => {
      // A failed load is retried by the next caller rather than remembered.
      this.loading = null;
      throw error;
    });
    await this.loading;
  }

  private async load(): Promise<void> {
    this.log = await loadApprovalLog({
      existingLog: this.log,
      logPath: this.logPath,
      storeFile: this.storeFile,
      homeNode: () => this.homeNode,
      approvals: this.approvals,
    });
    this.loaded = true;
    this.rearmRestoredTimers();
    // A program that ended while the daemon was down left its holds: given up now, as it would have.
    void this.releaseHoldsOfGonePrograms().catch(() => undefined);
  }

  /** Re-arm expiry for approvals restored from disk. */
  private rearmRestoredTimers(): void {
    const now = Date.now();
    for (const approval of this.approvals.values()) {
      if (!isOpenApprovalStatus(approval.status)) continue;
      if (this.pendingResolvers.has(approval.id)) continue;
      if (approval.requester.kind === 'in-process') {
        this.#internal(
          approval.id,
          { to: 'cancelled', actor: BROKER_ACTOR, cause: 'requester-restarted', note: 'the process that asked restarted, so nothing is waiting for this answer' },
          'Restored approval cancellation failed',
        );
        continue;
      }
      if (approval.expiresAt === undefined) {
        this.pendingResolvers.set(approval.id, { resolvers: [], externallyOwned: true });
        continue;
      }
      const remaining = approval.expiresAt - now;
      if (remaining <= 0) {
        this.#internal(
          approval.id,
          { to: 'expired', cause: 'deadline-while-down', note: 'deadline passed while the daemon was not running' },
          'Restored approval expiration failed',
        );
        continue;
      }
      const timer = setTimeout(() => {
        this.#internal(
          approval.id,
          { to: 'expired', cause: 'deadline', note: 'timed out after a restart re-armed its deadline' },
          'Approval expiration failed',
        );
      }, remaining);
      timer.unref?.();
      this.pendingResolvers.set(approval.id, { resolvers: [], timer, externallyOwned: true });
    }
  }

  /** A move the broker makes on its own (timer, signal, restart): no revision presented, failures logged. */
  #internal(id: string, transition: ApprovalTransition, failure: string): void {
    // The broker's own move, even when a signal it reacts to fires inside an approved change: queued, never refused.
    void approvedChangeScope.exit(() => this.#transition({ id, expectedRevision: undefined, transition })).catch((error: unknown) => {
      logger.warn(failure, { approvalId: id, error: failureText(error) });
    });
  }

  listApprovals(limit = 100): SharedApprovalRecord[] {
    return sortApprovals(this.approvals.values()).slice(0, Math.max(1, limit));
  }

  /** Give up every hold whose raising program is no longer running. */
  async releaseHoldsOfGonePrograms(): Promise<void> {
    await this.start();
    for (const approval of [...this.approvals.values()]) {
      if (!isOpenApprovalStatus(approval.status) || approval.requester.kind !== 'wire') continue;
      for (const hold of approval.requester.holds) {
        if (hold.releasedAt !== undefined || hold.process === undefined || !processEnded(hold.process)) continue;
        const note = `the program that asked (process ${processNumberOf(hold.process)}) is no longer running`;
        await approvedChangeScope.exit(() => this.#transition({
          id: approval.id,
          expectedRevision: undefined,
          transition: { to: 'released', actor: BROKER_ACTOR, holdId: hold.id, note },
        })).catch((error: unknown) => {
          logger.warn('Releasing the hold of a program that is no longer running failed', { approvalId: approval.id, error: failureText(error) });
        });
      }
    }
  }

  getApproval(approvalId: string): SharedApprovalRecord | null {
    return this.approvals.get(approvalId) ?? null;
  }

  /** Raise a shared ask, optionally restricted to its host-owned decision capability. */
  async raiseApproval(given: RequestSharedApprovalInput): Promise<RaisedApproval> {
    const worded = toolAskWords(given.request.tool, given.request.args);
    let question = worded?.question;
    if (!question && /^(?:Delegate work through|Request permission for) /.test(given.request.analysis.summary)) {
      try { question = this.#presenter?.(given.request, given.sessionId).question; } catch { question = undefined; }
    }
    const input: RequestSharedApprovalInput = question && given.request.analysis.summary !== question
      ? { ...given, request: { ...given.request, analysis: { ...given.request.analysis, summary: question } } } : given;
    await this.start();
    return this.#ownerApprovals.raise(input, {
      start: () => this.start(),
      approvals: this.approvals,
      pendingResolvers: this.pendingResolvers,
      raising: this.raising,
      homeNode: () => this.homeNode,
      create: (record) => this.#create(record),
      addHold: async (approvalId, hold) => {
        const outcome = await this.#transition({
          id: approvalId,
          expectedRevision: undefined,
          transition: { to: 'updated', actor: BROKER_ACTOR, addHold: hold, note: 'another surface raised the same ask' },
        });
        return outcome.applied ? outcome.record : null;
      },
      publish: (approval) => this.publish(approval),
      expire: (approvalId, note) => approvedChangeScope.exit(() => this.#transition({
        id: approvalId,
        expectedRevision: undefined,
        transition: { to: 'expired', cause: 'deadline', note },
      })).then(() => undefined),
      cancel: async (approvalId) => {
        await approvedChangeScope.exit(() => this.#transition({
          id: approvalId,
          expectedRevision: undefined,
          transition: { to: 'cancelled', actor: BROKER_ACTOR, cause: 'requester-left', note: 'requesting consumer no longer current' },
        }));
      },
      buildAudit,
      coalesceKey: approvalCoalesceKey,
      resolve: (id, decision, proof) => this.#resolveApproval(id, decision, proof),
    });
  }

  /** The resolver is an in-process capability, never part of a stored approval. */
  async raiseOwnerApproval(input: RequestSharedApprovalInput & { readonly requireOwnerDecision: OwnerApprovalGuard }): Promise<RaisedOwnerApproval> {
    if (!input.requireOwnerDecision) throw new Error('Owner approval requires a host guard.');
    return await this.raiseApproval(input) as RaisedOwnerApproval;
  }

  /** Raise an ask and wait for the answer, the in-process permission path. */
  async requestApproval(input: RequestSharedApprovalInput): Promise<PermissionPromptDecision> {
    const signal = input.signal;
    const ownedInput = { ...input, signal };
    return awaitPermission(async () => (await this.raiseApproval(ownedInput)).decision, signal);
  }

  /** Say you are handling an ask. Advisory: it gates nobody. */
  async claimApproval(approvalId: string, input: ApprovalActionInput): Promise<TransitionOutcome> {
    return this.#transition({
      id: approvalId,
      expectedRevision: input.expectedRevision,
      transition: { to: 'claimed', actor: actorOf(input), ...(input.note !== undefined ? { note: input.note } : {}) },
    }, { relayRequestId: input.relayRequestId });
  }

  async resolveApproval(approvalId: string, input: ResolveSharedApprovalInput): Promise<TransitionOutcome> {
    return this.#resolveApproval(approvalId, input);
  }

  /** Put `effect` in force when this approval is approved, inside the answer's write unit. */
  onApproved(approvalId: string, effect: () => unknown | Promise<unknown>, handler?: string): () => void {
    const change: ApprovedChange = { run: effect, handler: handler ?? (effect.name || 'an approved-change handler') };
    this.#approvedEffects.set(approvalId, change);
    return () => { if (this.#approvedEffects.get(approvalId) === change) this.#approvedEffects.delete(approvalId); };
  }

  async #resolveApproval(approvalId: string, input: ResolveSharedApprovalInput, proof?: OwnerApprovalProof): Promise<TransitionOutcome> {
    const approved = input.approved;
    const disposition = input.disposition;
    assertExplicitApprovalDisposition(approved, disposition);
    if (disposition === 'amended' && (input.remember === true || input.rememberTier !== undefined)) {
      throw Object.assign(new Error('An amendment cannot create a remembered approval rule.'), { code: 'INVALID_ARGUMENT', status: 400 });
    }
    await this.start();
    const approval = this.approvals.get(approvalId);
    let modifiedArgs = input.modifiedArgs;
    if (approval && input.selectedHunks !== undefined && approved && isOpenApprovalStatus(approval.status)) {
      const resolution = resolveApprovalHunkSelection(approval.request, input.selectedHunks);
      if (!resolution.ok) throw Object.assign(new Error(resolution.reason), { code: 'INVALID_ARGUMENT', status: 400 });
      modifiedArgs = resolution.modifiedArgs;
    }
    const argsDigest = approved && approval ? contentDigest(modifiedArgs ?? approval.request.args) : undefined;
    const keep = approval
      ? buildRememberedRule({ ruleStore: this.#ruleStore, presenter: this.#presenter, approval, tier: input.rememberTier, approved, answeredArgs: modifiedArgs })
      : undefined;
    const effect = approved ? this.#approvedEffects.get(approvalId) : undefined;
    const wire = approval !== undefined && raisedOverWire(approval);
    let withheldAnswer: string | undefined;
    if (approved && (approval?.request.attribution?.kind === 'exec-prompt' || wire) && typeof modifiedArgs?.['answer'] === 'string') {
      withheldAnswer = modifiedArgs['answer'];
      modifiedArgs = { ...modifiedArgs, answer: WITHHELD_ANSWER };
    }
    const decision: SharedApprovalDecision = {
      approved,
      ...(disposition !== undefined ? { disposition } : { disposition: approved ? 'approved' : 'denied' }),
      ...(input.remember !== undefined && !wire ? { remember: input.remember } : {}),
      ...(input.rememberTier !== undefined && !wire ? { rememberTier: input.rememberTier } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(modifiedArgs !== undefined ? { modifiedArgs } : {}),
      ...(argsDigest !== undefined ? { argsDigest } : {}),
      ...(input.relayRequestId !== undefined ? { relayRequestId: input.relayRequestId } : {}),
    };
    let outcome: TransitionOutcome;
    try {
      outcome = await this.#transition({
        id: approvalId,
        expectedRevision: input.expectedRevision,
        transition: {
          to: approved ? 'approved' : 'denied',
          actor: actorOf(input),
          decision,
          ...(withheldAnswer !== undefined ? { withheldAnswer } : {}),
          ...(proof !== undefined ? { ownerProof: proof } : {}),
          ...(input.note !== undefined ? { note: input.note } : {}),
        },
      }, { keep, effect });
    } catch (error) {
      if (!(error instanceof OwnerDecisionStaleError)) throw error;
      await this.#transition({
        id: approvalId,
        expectedRevision: undefined,
        transition: { to: 'cancelled', actor: BROKER_ACTOR, cause: 'owner-decision-stale', note: 'owner decision no longer current' },
      });
      throw error.cause instanceof Error ? error.cause : error;
    }
    if (outcome.applied && approval && !wire && input.rememberTier && input.rememberTier !== 'session') {
      await sweepRememberedApprovals({
        approval,
        input,
        approved,
        approvals: this.approvals,
        pendingResolvers: this.pendingResolvers,
        commit: (requests, cause) => this.#commit(requests, cause),
      });
    }
    return outcome;
  }

  async recordRemoteUpdate(
    approvalId: string,
    input: {
      readonly actor: string;
      readonly actorSurface?: string | undefined;
      readonly note?: string | undefined;
      readonly metadata?: Record<string, unknown> | undefined;
    },
  ): Promise<TransitionOutcome> {
    return this.#transition({
      id: approvalId,
      expectedRevision: undefined,
      transition: {
        to: 'updated',
        actor: { id: input.actor, surface: input.actorSurface ?? 'remote' },
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
      },
    });
  }

  async cancelApproval(approvalId: string, input: ApprovalActionInput): Promise<TransitionOutcome> {
    return this.#transition({
      id: approvalId,
      expectedRevision: input.expectedRevision,
      transition: { to: 'cancelled', actor: actorOf(input), cause: 'cancelled-by-actor', ...(input.note !== undefined ? { note: input.note } : {}) },
    }, { relayRequestId: input.relayRequestId });
  }

  /** A surface that raised this ask over the wire gives up its hold on it. */
  async releaseApproval(approvalId: string, input: Omit<ApprovalActionInput, 'expectedRevision'> & { readonly holdId?: string | undefined }): Promise<TransitionOutcome> {
    return this.#transition({
      id: approvalId,
      expectedRevision: undefined,
      transition: {
        to: 'released',
        actor: actorOf(input),
        ...(input.holdId !== undefined ? { holdId: input.holdId } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
      },
    });
  }

  async #transition(request: TransitionRequest, steps: CommitSteps = {}): Promise<TransitionOutcome> {
    await this.start();
    const [outcome] = await this.#commit([request], undefined, steps);
    return outcome!;
  }

  /** The one transition path, serialized inside `this.writes`. */
  async #commit(requests: readonly TransitionRequest[], cause?: ApprovalCause, steps: CommitSteps = {}): Promise<TransitionOutcome[]> {
    return commitApprovalTransitions({
      writes: this.writes,
      getLog: () => this.log,
      approvals: this.approvals,
      unsaved: this.#unsaved,
      pendingResolvers: this.pendingResolvers,
      ownerApprovals: this.#ownerApprovals,
      approvedEffects: this.#approvedEffects,
      presentationOf: (record) => this.presentationOf(record),
      resolvePending: (id, recorded, withheldAnswer) => this.resolvePending(id, recorded, withheldAnswer),
      publish: (approval) => this.publish(approval),
    }, requests, cause, steps);
  }

  /** Write a new record, and only then let anyone see it (F61). */
  async #create(record: SharedApprovalRecord): Promise<void> {
    refuseInsideApprovedChange();
    await this.writes.run(async () => {
      pruneTerminalApprovals(this.approvals);
      await appendApprovalRecords({ log: this.log, approvals: this.approvals, unsaved: this.#unsaved, records: [record] });
      this.approvals.set(record.id, record);
    });
  }

  /** Resolve every waiter attached to an approval (coalesced asks share one record). */
  private resolvePending(approvalId: string, recorded: SharedApprovalDecision, withheldAnswer?: string): void {
    this.#ownerApprovals.retire(approvalId);
    this.#approvedEffects.delete(approvalId);
    const pending = this.pendingResolvers.get(approvalId);
    if (!pending) return;
    const ordinary = ordinaryApprovalDecision(recorded);
    const decision = withheldAnswer !== undefined && ordinary.modifiedArgs !== undefined
      ? { ...ordinary, modifiedArgs: { ...ordinary.modifiedArgs, answer: withheldAnswer } }
      : ordinary;
    if (pending.timer) clearTimeout(pending.timer);
    if (recorded.disposition === 'cancelled' || recorded.disposition === 'expired') pending.promptController?.abort();
    for (const resolve of pending.resolvers) resolve(decision);
    this.pendingResolvers.delete(approvalId);
  }

  /** Word every ask this broker publishes and lists with `presenter`. */
  usePresentation(presenter: ((request: PermissionPromptRequest, sessionId?: string | undefined) => AskPresentation) | null): void {
    this.#presenter = presenter;
  }

  /** The approvals log file path. */
  historyPath(): string {
    return this.logPath;
  }

  keepRememberedRulesIn(store: Pick<UserPermissionRuleStore, 'remember'>): void {
    this.#ruleStore = store;
  }

  /** How an open question names its asker when it is shown. */
  useAskerNames(resolve: ((principalId: string, kept: string) => string | undefined) | null): void {
    this.#askerName = resolve;
  }

  /** The record as it is shown now. */
  shownRecord(record: SharedApprovalRecord): SharedApprovalRecord {
    return buildShownApprovalRecord(record, this.#askerName);
  }

  presentationOf(given: SharedApprovalRecord, full = false): AskPresentation | undefined {
    return buildApprovalPresentation(given, this.#presenter, this.#askerName, full);
  }

  private publish(approval: SharedApprovalRecord): void {
    publishApprovalUpdate({
      approval,
      publisher: this.publisher,
      listeners: this.listeners,
      shownRecord: (record) => this.shownRecord(record),
      presentationOf: (record) => this.presentationOf(record),
    });
  }
}
