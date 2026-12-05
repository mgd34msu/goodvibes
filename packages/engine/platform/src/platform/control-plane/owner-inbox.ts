/**
 * The owner inbox: one list of everything waiting on the owner, answered once,
 * from any surface.
 *
 * It holds two sources behind one shape. Permission asks stay in the approval
 * broker, which already keeps them, settles their waiters and fans them out;
 * the inbox reads them from it and answers them through it. Everything else a
 * subsystem or an agent needs from the owner (a question, a channel claim, a
 * purchase window, an action queued while the owner was away) is posted here and kept
 * in the question store: one SQLite file in the owner's home that the daemon,
 * both terminal apps and their agents all open (question-store.ts).
 */
import { currentRecordReach } from '@goodvibes/engine/daemon-api';
import { systemActor, type Actor } from '@goodvibes/engine/daemon-api/http-policy';
import type { AskPresentation } from '../permissions/ask-presentation.js';
import { logger } from '../utils/logger.js';
import { FenceIssuer } from '../utils/owner-fence.js';
import type { RevisionSource } from '../utils/revision.js';
import { approvalViewerOfActor, localApprovalActions, type ApprovalActions } from './approval-actions.js';
import { isSettledWording, settledPresentation } from './approval-broker.js';
import { readApproval, type ApprovalViewer } from './approval-lifecycle.js';
import {
  askerLivenessPath,
  isClaimGone,
  isTakerGone,
  processTaker,
  sessionAskerKey,
  settleAskerLock,
  type OwnerAskerKind,
} from './owner-asker-liveness.js';
import {
  answerApprovalItem,
  answerDecisionItem,
  answerItemWithEffect,
  reportOwnerAnswerDelivery,
  waitForOwnerInboxAnswer,
  type AnswerFlowDeps,
} from './owner-inbox-answering.js';
import {
  askerOf,
  checkOwnerAnswer,
  clip,
  closedRefusal,
  decisionInProgressRefusal,
  DEFAULT_LIST_LIMIT,
  matchesFilter,
  MAX_LIST_LIMIT,
  newestFirst,
  OWNER_INBOX_UPDATE_WIRE_EVENT,
  OwnerInboxInputError,
  parseOwnerInboxCursor,
  projectApproval,
  projectStored,
  sortTime,
  storedStatus,
  unknownRefusal,
  validateNewOwnerItem,
} from './owner-inbox-projection.js';
import type {
  NewOwnerItem,
  OwnerAnswer,
  OwnerAnswerDeliveryReport,
  OwnerAnswerEffect,
  OwnerAnswerOutcome,
  OwnerAnswerReader,
  OwnerAnswerSource,
  OwnerAsker,
  OwnerAskerPresence,
  OwnerAskerPresenceProbe,
  OwnerInboxApprovalSource,
  OwnerInboxListener,
  OwnerInboxListFilter,
  OwnerInboxOptions,
  OwnerInboxPage,
  OwnerInboxPort,
  OwnerItem,
  OwnerItemPresenter,
  OwnerPostOutcome,
} from './owner-inbox-types.js';
import {
  OWNER_ANSWER_AGENT_METADATA,
  OWNER_ANSWER_SESSION_METADATA,
  OWNER_ASKER_SESSION_FILE_METADATA,
  sharedQuestionStore,
  storedEntryVersion,
  type QuestionAskerScope,
  type QuestionStore,
  type StoredOwnerEntry,
  type StoredOwnerItemKind,
} from './question-store.js';

export { OWNER_ANSWER_AGENT_METADATA, OWNER_ANSWER_SESSION_METADATA, OWNER_ASKER_SESSION_FILE_METADATA };
export {
  handleOwnerDecisions,
  isOwnerDecisionHandledHere,
} from './owner-inbox-answering.js';
export {
  answerAgentOf,
  answerSessionOf,
  askerOf,
  isAskedBySession,
  listEveryOwnerItem,
  listEveryOwnerItemReport,
  OWNER_ASKER_HOST_METADATA,
  OWNER_INBOX_UPDATE_WIRE_EVENT,
  OWNER_ITEM_KINDS,
  OWNER_ITEM_LIMITS,
  ownerInboxCursorOf,
  OwnerInboxInputError,
  parseOwnerInboxCursor,
  questionClosedText,
  readOwnerAnswerDelivery,
  readOwnerItem,
  validateNewOwnerItem,
} from './owner-inbox-projection.js';
export type {
  NewOwnerItem,
  OwnerAnswer,
  OwnerAnswerDelivery,
  OwnerAnswerDeliveryReport,
  OwnerAnswerDeliveryState,
  OwnerAnswerEffect,
  OwnerAnswerOutcome,
  OwnerAnswerReader,
  OwnerAnswerSource,
  OwnerAsker,
  OwnerAskerPresence,
  OwnerAskerPresenceProbe,
  OwnerDecisionHandler,
  OwnerInboxApprovalSource,
  OwnerInboxListener,
  OwnerInboxListFilter,
  OwnerInboxListReport,
  OwnerInboxOptions,
  OwnerInboxPage,
  OwnerInboxPort,
  OwnerItem,
  OwnerItemKind,
  OwnerItemPresenter,
  OwnerItemStatus,
  OwnerPostOutcome,
} from './owner-inbox-types.js';

export class OwnerInbox implements RevisionSource, OwnerInboxPort, OwnerAnswerReader {
  readonly id = 'owner inbox';
  readonly #questions: QuestionStore;
  readonly #approvals: OwnerInboxApprovalSource | undefined;
  /** The approvals port over the broker: every approval item is read and answered through it. */
  readonly #approvalActions: ApprovalActions | undefined;
  readonly #now: () => number;
  readonly #listeners = new Set<OwnerInboxListener>();
  /** Decision handlers run under a fence of this inbox, narrowed to the item's deadline; dispose stops them. */
  readonly #decisionFences = new FenceIssuer('owner decisions');
  readonly #unsubscribeApprovals: (() => void) | undefined;
  #probes: OwnerAskerPresenceProbe[];
  #approvalRevision = 0;
  /** While anyone listens: the store's change feed, so a change made by another process is heard too. */
  #stopStoreChanges: (() => void) | null = null;
  /** Words for each item; set by the composition with the facts (usePresentation). */
  #presenter: OwnerItemPresenter | null = null;
  /** Rows this inbox already announced itself, by id: the store's feed repeats them and is skipped once. */
  readonly #announced = new Map<string, string>();
  /** Effects of an answer, by the key prefix their items are posted under (handleAnswers). */
  readonly #answerEffects = new Map<string, OwnerAnswerEffect>();
  /** The one wake at the next open item's deadline, while this inbox publishes to surfaces (#armExpiry). */
  #expiryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Items whose expiry this inbox announced, so each is announced once. */
  readonly #expiredAnnounced = new Set<string>();
  /** The wake was armed once with a publisher: later posts and heard rows re-arm it. */
  #expiryArmed = false;

  constructor(options: OwnerInboxOptions) {
    this.#questions = options.questions;
    this.#approvals = options.approvals;
    this.#approvalActions = options.approvalActions ?? (options.approvals ? localApprovalActions(options.approvals) : undefined);
    this.#probes = [...(options.presence ?? [])];
    this.#now = options.now ?? Date.now;
    this.#unsubscribeApprovals = this.#approvals?.subscribe((record) => {
      this.#approvalRevision += 1;
      this.#emit(projectApproval(record, readApproval(record, this.#viewer(undefined), this.#now())));
    });
    this.#armExpiry();
  }

  /**
   * Expiry closes an item without a write, so the inbox that publishes to
   * surfaces wakes once at the next open item's deadline and announces each
   * item that expired.
   */
  #armExpiry(): void {
    if (!this.#approvals?.eventPublisher) return;
    this.#expiryArmed = true;
    const now = this.#now();
    let next: number | undefined;
    for (const entry of this.#questions.entries()) {
      const expiresAt = entry.item.expiresAt;
      if (expiresAt === undefined || entry.closedAt !== undefined || this.#expiredAnnounced.has(entry.item.id)) continue;
      if (expiresAt > now) { if (next === undefined || expiresAt < next) next = expiresAt; continue; }
      const projected = this.#project(entry, now);
      if (projected.status !== 'expired') continue;
      this.#expiredAnnounced.add(entry.item.id);
      this.#emit(projected);
    }
    if (this.#expiryTimer) clearTimeout(this.#expiryTimer);
    this.#expiryTimer = undefined;
    if (next === undefined) return;
    this.#expiryTimer = setTimeout(() => { this.#expiryTimer = undefined; this.#armExpiry(); }, Math.max(0, next - now) + 1);
    this.#expiryTimer.unref?.();
  }

  /** Moves on every post, answer, withdrawal and delivery in any process, and on every approval change. */
  revision(): number {
    return this.#questions.revision() + this.#approvalRevision;
  }

  /** Add a place this process reads askers from, ahead of the ones it has. */
  usePresence(probe: OwnerAskerPresenceProbe): void {
    this.#probes = [probe, ...this.#probes];
  }

  /** Whether the asker has a question still open (not answered, withdrawn or expired). One indexed read. */
  #hasOpenQuestion(scope: QuestionAskerScope): boolean {
    const now = this.#now();
    return this.#questions.undelivered(scope).some((entry) => storedStatus(entry, now, this.#claimGone) === 'open');
  }

  /** Whether the process that holds a decision claim on this inbox's store is gone. */
  #claimGone = (token: string): boolean => isClaimGone(this.#questions.path, token);

  #settleAsker(asker: OwnerAsker): boolean {
    let running = false;
    if (asker.agent !== undefined) {
      const agent = asker.agent;
      running = settleAskerLock(this.askerLivenessPath('agent', agent), () => !this.#hasOpenQuestion({ agent })) || running;
    }
    if (asker.session !== undefined) {
      const scope = { session: asker.session, sessionFile: asker.sessionFile };
      const key = sessionAskerKey({ session: asker.session, sessionFile: asker.sessionFile });
      running = settleAskerLock(this.askerLivenessPath('session', key), () => !this.#hasOpenQuestion(scope)) || running;
    }
    return running;
  }

  /** A question of this asker closed: its lock file goes if nothing of it is open or running any more. */
  #closed(item: Pick<OwnerItem, 'metadata'>): void {
    const asker = askerOf(item);
    if (asker === undefined) return;
    try {
      this.#settleAsker(asker);
    } catch (error) {
      logger.debug('[owner-inbox] could not settle an asker\'s lock after a question closed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  #presenceOf = (asker: OwnerAsker): OwnerAskerPresence => {
    const running = this.#settleAsker(asker);
    for (const probe of this.#probes) {
      try {
        const found = probe(asker, running);
        if (found) return found;
      } catch (error) {
        logger.debug('[owner-inbox] a presence probe failed; trying the next', { error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { state: running ? 'attached' : 'closed' };
  };

  /** {@link OwnerAnswerReader}: beside this inbox's store, so every process on the store reads the same lock. */
  askerLivenessPath(kind: OwnerAskerKind, id: string): string {
    return askerLivenessPath(this.#questions.path, kind, id);
  }

  #project(entry: StoredOwnerEntry, now: number): OwnerItem {
    const item = projectStored(entry, now, this.#presenceOf, this.#claimGone);
    // Expiry closes a question without any write; the first read after it settles the asker's lock file.
    if (item.status === 'expired' && entry.closedAt === undefined) this.#closed(item);
    return item;
  }

  /** The viewer an authenticated actor is, for approval items (no actor: the owner, in this process). */
  viewerOf(actor: Actor | undefined): ApprovalViewer {
    return this.#approvalActions?.viewerOf(actor) ?? approvalViewerOfActor(actor, 'local');
  }

  #viewer(viewer: ApprovalViewer | undefined): ApprovalViewer {
    return viewer ?? this.viewerOf(systemActor('owner-inbox'));
  }

  /** Word every item this inbox lists, answers or announces with `presenter`. */
  usePresentation(presenter: OwnerItemPresenter | null): void {
    this.#presenter = presenter;
  }

  #present(item: OwnerItem, full = false): OwnerItem {
    const presenter = this.#presenter;
    if (presenter === null) return item;
    try {
      const record = item.kind === 'approval' ? this.#approvals?.getApproval(item.id) : undefined;
      const kept = record && item.status !== 'open' ? record.metadata['wording'] : undefined;
      // A settled ask reads as it was asked: its kept words, never words rebuilt from withheld arguments.
      const worded = isSettledWording(kept) ? { ...presenter(item, record?.request), ...settledPresentation(kept) } : presenter(item, record?.request);
      const presentation: AskPresentation = full ? worded : { ...worded, details: [] };
      return { ...item, presentation, ...(item.kind === 'approval' ? { title: presentation.title } : {}) };
    } catch (error) {
      logger.debug('[owner-inbox] an item could not be worded; it is listed without its words', { itemId: item.id, error: error instanceof Error ? error.message : String(error) });
      return item;
    }
  }

  get(id: string, viewer?: ApprovalViewer): OwnerItem | undefined {
    const entry = this.#questions.get(id);
    if (entry) return this.#present(this.#project(entry, this.#now()), true);
    const row = this.#approvalActions?.get(id, this.#viewer(viewer));
    return row ? this.#present(projectApproval(row.record, row.reading, this.#approvalActions?.homeNode), true) : undefined;
  }

  async find(id: string, viewer?: ApprovalViewer): Promise<OwnerItem | undefined> {
    return this.get(id, viewer);
  }

  async list(filter: OwnerInboxListFilter = {}): Promise<readonly OwnerItem[]> {
    return this.listNow(filter);
  }

  /** The same list, for an in-process caller that cannot await. */
  listNow(filter: OwnerInboxListFilter = {}): readonly OwnerItem[] {
    return this.listPageNow(filter).items;
  }

  /** One page of the list, newest first, and the cursor of the page after it. */
  listPageNow(filter: OwnerInboxListFilter = {}): OwnerInboxPage {
    const after = parseOwnerInboxCursor(filter.cursor);
    if (after === null) throw new OwnerInboxInputError(`"${filter.cursor}" is not an inbox list cursor; pass back a nextCursor the list returned.`, 'cursor');
    // The publisher is set after this inbox is built: the first read once it is set arms the expiry wake.
    if (!this.#expiryArmed && this.#approvals?.eventPublisher) this.#armExpiry();
    const now = this.#now();
    const kinds = filter.kinds && filter.kinds.length > 0 ? new Set(filter.kinds) : null;
    const limit = Math.min(MAX_LIST_LIMIT, Math.max(1, Math.trunc(filter.limit ?? DEFAULT_LIST_LIMIT)));
    const items: OwnerItem[] = [];
    const afterCursor = (item: OwnerItem): boolean => !after || sortTime(item) < after.time || (sortTime(item) === after.time && item.id > after.id);
    const actions = this.#approvalActions;
    const reach = currentRecordReach();
    if (actions && (!kinds || kinds.has('approval'))) {
      const viewer = this.#viewer(filter.viewer);
      const rows = actions.page
        ? actions.page(viewer, { limit: limit + 1, include: (record) => { const item = projectApproval(record, undefined, actions.homeNode); return matchesFilter(item, filter, kinds) && afterCursor(item) && (!reach || reach('approval', record.id)); } })
        : actions.list(viewer, MAX_LIST_LIMIT);
      for (const row of rows) {
        const item = projectApproval(row.record, row.reading, actions.homeNode);
        if (matchesFilter(item, filter, kinds)) items.push(item);
      }
    }
    for (const entry of reach ? [] : this.#questions.entries()) {
      const item = this.#project(entry, now);
      if (matchesFilter(item, filter, kinds)) items.push(item);
    }
    items.sort(newestFirst);
    const from = after ? items.filter(afterCursor) : items;
    const page = from.length > limit ? from.slice(0, limit) : from;
    const last = page[page.length - 1];
    return {
      items: page.map((item) => this.#present(item)),
      ...(from.length > page.length && last ? { nextCursor: `${sortTime(last)}:${last.id}` } : {}),
    };
  }

  /** Post an item for the owner. */
  async post(input: NewOwnerItem, postedBy?: string): Promise<OwnerPostOutcome> {
    return this.postNow(input, postedBy);
  }

  postNow(input: NewOwnerItem, postedBy?: string): OwnerPostOutcome {
    const item = validateNewOwnerItem(input);
    const now = this.#now();
    const { created, entry } = this.#questions.post(
      { ...item, ...(postedBy !== undefined ? { postedBy } : {}) },
      now,
      (existing) => storedStatus(existing, now, this.#claimGone) === 'open',
    );
    const projected = this.#project(entry, now);
    if (created) this.#emitStored(entry, projected);
    if (created && projected.expiresAt !== undefined) this.#armExpiry();
    return { created, item: projected };
  }

  /** The newest item ever posted under `key`, open or closed. */
  latestByKey(kind: StoredOwnerItemKind, key: string): OwnerItem | undefined {
    let latest: StoredOwnerEntry | undefined;
    for (const entry of this.#questions.entries()) {
      if (entry.item.kind !== kind || entry.item.key !== key) continue;
      if (latest === undefined || entry.item.createdAt >= latest.item.createdAt) latest = entry;
    }
    return latest === undefined ? undefined : this.#project(latest, this.#now());
  }

  /** Who posted an item over the wire, for the route that lets only that principal withdraw it. */
  postedBy(id: string): string | undefined {
    return this.#questions.get(id)?.item.postedBy;
  }

  #answerFlowDeps(): AnswerFlowDeps {
    return {
      questions: this.#questions,
      now: this.#now,
      decisionFences: this.#decisionFences,
      project: (entry, now) => this.#project(entry, now),
      emitStored: (entry, item) => this.#emitStored(entry, item),
      closed: (item) => this.#closed(item),
    };
  }

  /** Answer an open item. The first answer wins. */
  async answer(id: string, answer: OwnerAnswer, by: OwnerAnswerSource = { actor: 'owner', surface: 'local', owner: true }, viewer?: ApprovalViewer): Promise<OwnerAnswerOutcome> {
    const now = this.#now();
    const entry = this.#questions.get(id);
    if (entry) {
      const item = this.#project(entry, now);
      if (item.status !== 'open') return { applied: false, item, refusal: closedRefusal(item) };
      if (entry.applyingToken !== undefined && !isClaimGone(this.#questions.path, entry.applyingToken)) {
        return { applied: false, item, refusal: decisionInProgressRefusal() };
      }
      const checked = checkOwnerAnswer(item, answer);
      if ('refusal' in checked) return { applied: false, item, refusal: checked.refusal };
      if (item.kind === 'decision') return answerDecisionItem(this.#answerFlowDeps(), item, checked.answer, by);
      const effect = this.#answerEffectFor(item.key);
      if (effect) return answerItemWithEffect(this.#answerFlowDeps(), item, checked.answer, by, effect);
      const result = this.#questions.answer(id, checked.answer, by, this.#now());
      if (!result) return { applied: false, refusal: unknownRefusal(id) };
      const answered = this.#project(result.entry, now);
      if (!result.applied) return { applied: false, item: answered, refusal: closedRefusal(answered) };
      this.#emitStored(result.entry, answered);
      this.#closed(answered);
      return { applied: true, item: answered, ...(answered.delivery ? { delivery: answered.delivery } : {}) };
    }
    const actions = this.#approvalActions;
    const row = actions?.get(id, this.#viewer(viewer));
    if (!row || !actions) return { applied: false, refusal: unknownRefusal(id) };
    return answerApprovalItem(actions, row.record, answer, by, this.#viewer(viewer));
  }

  /** A producer takes back an open item it posted. */
  withdraw(id: string, reason: string): OwnerAnswerOutcome {
    const now = this.#now();
    const result = this.#questions.withdraw(id, clip(reason.trim() || 'no longer needed', 500), now);
    if (!result) return { applied: false, refusal: unknownRefusal(id) };
    const item = this.#project(result.entry, now);
    if (!result.applied && item.status === 'open' && result.entry.applyingToken !== undefined) {
      return { applied: false, item, refusal: decisionInProgressRefusal() };
    }
    if (!result.applied) return { applied: false, item, refusal: closedRefusal(item) };
    this.#emitStored(result.entry, item);
    this.#closed(item);
    return { applied: true, item };
  }

  /**
   * Cancel any open approval asks belonging to a contract that has failed, been
   * cancelled, or ended so dead work never stays stuck waiting on approval.
   */
  async retireContractApprovals(options: {
    readonly sessionId?: string | undefined;
    readonly agentIds?: ReadonlySet<string> | undefined;
    readonly reason: string;
  }): Promise<number> {
    const actions = this.#approvalActions;
    if (!actions) return 0;
    const viewer = this.#viewer(undefined);
    const note = clip(options.reason.trim() || 'The work ended.', 500);
    let cancelled = 0;
    for (const row of actions.list(viewer, MAX_LIST_LIMIT)) {
      const { record } = row;
      if (record.status !== 'pending' && record.status !== 'claimed') continue;
      const attribution = record.request.attribution;
      const attributedAgentId = attribution !== undefined
        && 'agentId' in attribution
        && typeof attribution.agentId === 'string'
        ? attribution.agentId
        : undefined;
      const matches = attributedAgentId !== undefined
        ? (options.agentIds?.has(attributedAgentId) === true)
        : (options.sessionId !== undefined && record.sessionId === options.sessionId);
      if (!matches) continue;
      try {
        const outcome = await actions.cancel(record.id, {
          actor: 'owner-inbox',
          actorSurface: 'system',
          expectedRevision: record.revision,
          note,
        }, viewer);
        if (outcome.applied) cancelled += 1;
      } catch (error) {
        logger.debug('[owner-inbox] a contract approval could not be retired on end', {
          approvalId: record.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return cancelled;
  }

  /** {@link OwnerAnswerReader}: one asker's open questions and the answers it has not taken. */
  pendingFor(scope: QuestionAskerScope): readonly OwnerItem[] {
    const now = this.#now();
    return this.#questions.undelivered(scope).map((entry) => this.#project(entry, now)).filter((item) => item.status !== 'expired');
  }

  /** {@link OwnerAnswerReader}: mark an answer taken by this process. */
  take(id: string): boolean {
    const path = this.#questions.path;
    return this.#questions.take(id, processTaker(path), this.#now(), (taker) => isTakerGone(path, taker));
  }

  /** {@link OwnerAnswerReader}: confirm these answers were delivered. */
  confirmDelivered(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const now = this.#now();
    for (const id of this.#questions.confirmDelivered(ids, processTaker(this.#questions.path), now)) {
      const entry = this.#questions.get(id);
      if (!entry) continue;
      this.#emitStored(entry, this.#project(entry, now));
      this.#closed(entry.item);
    }
  }

  /** A session will never be opened again: withdraw open questions and mark waiting answers undeliverable. */
  settleSession(sessionId: string, why: string, sessionFile?: string): void {
    const now = this.#now();
    const changed = this.#questions.settleSession(
      sessionId,
      `${why}, so the question will not be answered there`,
      `${why} before the answer reached it. The answer is kept on the question.`,
      now,
      sessionFile,
    );
    for (const id of changed) {
      const entry = this.#questions.get(id);
      if (entry) {
        this.#emitStored(entry, this.#project(entry, now));
        this.#closed(entry.item);
      }
    }
  }

  /** The asking side's report on an answer. */
  reportDelivery(id: string, report: OwnerAnswerDeliveryReport): OwnerAnswerOutcome {
    return reportOwnerAnswerDelivery(this.#answerFlowDeps(), id, report);
  }

  /** Resolves when the item stops being open, whichever process closed it. */
  waitForAnswer(id: string, signal?: AbortSignal): Promise<OwnerItem> {
    return waitForOwnerInboxAnswer({
      get: (itemId) => this.get(itemId),
      subscribe: (listener) => this.subscribe(listener),
      now: this.#now,
    }, id, signal);
  }

  /** Hear every change of an item: this inbox's own writes at once, and writes by other processes. */
  subscribe(listener: OwnerInboxListener): () => void {
    this.#listeners.add(listener);
    this.#stopStoreChanges ??= this.#questions.onChange((changed) => this.#heard(changed));
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) this.#stopListening();
    };
  }

  /** Carry out the owner's answer on items posted under `keyPrefix` inside the answer. */
  handleAnswers(keyPrefix: string, effect: OwnerAnswerEffect): () => void {
    this.#answerEffects.set(keyPrefix, effect);
    const stopFeed = this.subscribe(() => {});
    return () => {
      stopFeed();
      if (this.#answerEffects.get(keyPrefix) === effect) this.#answerEffects.delete(keyPrefix);
    };
  }

  #answerEffectFor(key: string | undefined): OwnerAnswerEffect | undefined {
    if (key === undefined) return undefined;
    for (const [prefix, effect] of this.#answerEffects) if (key.startsWith(prefix)) return effect;
    return undefined;
  }

  #applyHeardAnswer(item: OwnerItem): void {
    if (item.status !== 'answered' || !item.answer) return;
    const effect = this.#answerEffectFor(item.key);
    if (!effect) return;
    void effect(item, item.answer).catch((error: unknown) => {
      logger.error('[owner-inbox] an answer recorded by another process could not be applied here', {
        itemId: item.id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  dispose(): void {
    if (this.#expiryTimer) clearTimeout(this.#expiryTimer);
    this.#expiryTimer = undefined;
    this.#decisionFences.retire('the owner inbox closed');
    this.#answerEffects.clear();
    this.#unsubscribeApprovals?.();
    this.#listeners.clear();
    this.#stopListening();
    this.#questions.close();
  }

  #stopListening(): void {
    this.#stopStoreChanges?.();
    this.#stopStoreChanges = null;
    this.#announced.clear();
  }

  #heard(changed: readonly StoredOwnerEntry[]): void {
    const now = this.#now();
    for (const entry of changed) {
      const id = entry.item.id;
      const own = this.#announced.get(id);
      this.#announced.delete(id);
      if (own === storedEntryVersion(entry)) continue;
      const item = this.#project(entry, now);
      this.#emit(item);
      this.#applyHeardAnswer(item);
    }
    if (changed.some((entry) => entry.item.expiresAt !== undefined)) this.#armExpiry();
  }

  #emitStored(entry: StoredOwnerEntry, item: OwnerItem): void {
    if (this.#stopStoreChanges !== null) this.#announced.set(entry.item.id, storedEntryVersion(entry));
    this.#emit(item);
  }

  #emit(projected: OwnerItem): void {
    const item = this.#present(projected);
    if (item.kind !== 'approval') {
      try {
        this.#approvals?.eventPublisher?.publishEvent(OWNER_INBOX_UPDATE_WIRE_EVENT, { item, createdAt: this.#now() });
      } catch (error) {
        logger.warn('[owner-inbox] the update could not be published', { itemId: item.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    for (const listener of [...this.#listeners]) {
      try {
        listener(item);
      } catch (error) {
        logger.warn('[owner-inbox] a listener failed', { itemId: item.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
}

/**
 * Build an inbox over the home's one store at `questionsPath`
 * (question-store.ts `ownerInboxStorePath`) and, in the daemon, its approval
 * broker. Every instance in one process shares one connection to the store.
 */
export function createOwnerInbox(options: {
  readonly questionsPath: string;
  readonly approvals?: OwnerInboxApprovalSource | undefined;
  readonly presence?: readonly OwnerAskerPresenceProbe[] | undefined;
  readonly now?: (() => number) | undefined;
}): OwnerInbox {
  return new OwnerInbox({
    questions: sharedQuestionStore(options.questionsPath),
    ...(options.approvals !== undefined ? { approvals: options.approvals } : {}),
    ...(options.presence !== undefined ? { presence: options.presence } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
}
