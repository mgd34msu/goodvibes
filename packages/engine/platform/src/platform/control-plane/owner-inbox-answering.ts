import { randomUUID } from 'node:crypto';
import { refusal } from '@goodvibes/engine/errors';
import type { FenceIssuer } from '../utils/owner-fence.js';
import type { ApprovalActions } from './approval-actions.js';
import type { SharedApprovalRecord } from './approval-broker.js';
import { formatApprovalRef, type ApprovalViewer } from './approval-lifecycle.js';
import { isClaimGone, processTaker } from './owner-asker-liveness.js';
import {
  answerSessionOf,
  APPROVE,
  approvalStatus,
  checkOwnerAnswer,
  clip,
  closedRefusal,
  decisionInProgressRefusal,
  invalidAnswerRefusal,
  OWNER_ITEM_LIMITS,
  projectApproval,
  unknownRefusal,
} from './owner-inbox-projection.js';
import type {
  OwnerAnswer,
  OwnerAnswerDeliveryReport,
  OwnerAnswerEffect,
  OwnerAnswerOutcome,
  OwnerAnswerSource,
  OwnerDecisionHandler,
  OwnerInboxListener,
  OwnerItem,
} from './owner-inbox-types.js';
import type { QuestionStore, StoredOwnerEntry } from './question-store.js';

/** Decision handlers of this process, by the key prefix their items are posted under. */
const decisionHandlers = new Map<string, OwnerDecisionHandler>();

/** Handle the owner's choices on decision items posted under `keyPrefix`; returns the unregister. */
export function handleOwnerDecisions(keyPrefix: string, handler: OwnerDecisionHandler): () => void {
  decisionHandlers.set(keyPrefix, handler);
  return () => { if (decisionHandlers.get(keyPrefix) === handler) decisionHandlers.delete(keyPrefix); };
}

function decisionHandlerFor(key: string | undefined): OwnerDecisionHandler | undefined {
  if (key === undefined) return undefined;
  for (const [prefix, handler] of decisionHandlers) if (key.startsWith(prefix)) return handler;
  return undefined;
}

/** True when this process made the decision posted under `key`, so the owner's choice on it is applied here. */
export function isOwnerDecisionHandledHere(key: string | undefined): boolean {
  return decisionHandlerFor(key) !== undefined;
}

/** The app a decision was made in, as a person names it (its item's `surface`: `tui`, `agent`, `daemon`). */
function decidingAppWords(surface: unknown): string {
  if (surface === 'tui') return 'the terminal app';
  if (surface === 'agent') return 'the Agent';
  if (surface === 'daemon' || surface === 'hosted') return 'the daemon';
  return typeof surface === 'string' && surface.trim() ? surface : 'another app';
}

export interface AnswerFlowDeps {
  readonly questions: QuestionStore;
  readonly now: () => number;
  readonly decisionFences: FenceIssuer;
  readonly project: (entry: StoredOwnerEntry, now: number) => OwnerItem;
  readonly emitStored: (entry: StoredOwnerEntry, item: OwnerItem) => void;
  readonly closed: (item: Pick<OwnerItem, 'metadata'>) => void;
}

/**
 * Claim, apply, commit for an item whose answer has an effect here: the
 * item is claimed in the store (a second answer and a withdrawal are refused
 * while the claim is held), the effect is awaited, and the claim's own token
 * records the owner's answer. A failed effect releases the claim.
 */
export async function answerItemWithEffect(
  deps: AnswerFlowDeps,
  item: OwnerItem,
  answer: OwnerAnswer,
  by: OwnerAnswerSource,
  effect: OwnerAnswerEffect,
): Promise<OwnerAnswerOutcome> {
  const { questions, now: getNow, project, emitStored, closed } = deps;
  const path = questions.path;
  const token = `${processTaker(path)}:${randomUUID()}`;
  const claimed = questions.claimDecision(item.id, token, getNow(), (held) => isClaimGone(path, held));
  if (!claimed) return { applied: false, refusal: unknownRefusal(item.id) };
  if (!claimed.claimed) {
    const current = project(claimed.entry, getNow());
    return { applied: false, item: current, refusal: current.status === 'open' ? decisionInProgressRefusal() : closedRefusal(current) };
  }
  emitStored(claimed.entry, project(claimed.entry, getNow()));
  try {
    await effect(item, answer);
  } catch (error) {
    questions.releaseDecision(item.id, token, getNow());
    const released = questions.get(item.id);
    return {
      applied: false,
      ...(released ? { item: project(released, getNow()) } : {}),
      refusal: refusal({
        code: 'ANSWER_NOT_APPLIED',
        state: 'still open',
        reason: error instanceof Error ? error.message : String(error),
        next: ['Answer it again once the cause is fixed; nothing was changed.'],
        status: 409,
      }),
    };
  }
  const now = getNow();
  const result = questions.commitDecision(item.id, token, answer, by, now);
  if (!result) return { applied: false, refusal: unknownRefusal(item.id) };
  const answered = project(result.entry, now);
  if (!result.applied) return { applied: false, item: answered, refusal: closedRefusal(answered) };
  emitStored(result.entry, answered);
  closed(answered);
  return { applied: true, item: answered };
}

/**
 * A decision item's choice is carried out before it is recorded, by the
 * process whose gate decided, so the answer on the item says what was done.
 */
export async function answerDecisionItem(
  deps: AnswerFlowDeps,
  item: OwnerItem,
  answer: OwnerAnswer,
  by: OwnerAnswerSource,
): Promise<OwnerAnswerOutcome> {
  const { questions, now: getNow, decisionFences, project, emitStored, closed } = deps;
  const handler = decisionHandlerFor(item.key);
  if (!handler) {
    return {
      applied: false,
      item,
      refusal: refusal({
        code: 'DECIDED_ELSEWHERE',
        state: 'still open',
        reason: `Jev made this decision in ${decidingAppWords(item.metadata?.['surface'])}, and only that app can apply a choice on it.`,
        next: ['Choose it under Decisions in Waiting for you, in the app that made it, while that session is running.', 'Or add a standing rule in Permissions and safety, Rules ("add a rule").'],
        status: 409,
      }),
    };
  }
  const path = questions.path;
  const token = `${processTaker(path)}:${randomUUID()}`;
  const claimed = questions.claimDecision(item.id, token, getNow(), (held) => isClaimGone(path, held));
  if (!claimed) return { applied: false, refusal: unknownRefusal(item.id) };
  if (!claimed.claimed) {
    const current = project(claimed.entry, getNow());
    return { applied: false, item: current, refusal: current.status === 'open' ? decisionInProgressRefusal() : closedRefusal(current) };
  }
  emitStored(claimed.entry, project(claimed.entry, getNow()));
  const fence = decisionFences.peek().narrow({ deadline: item.expiresAt });
  let done: string;
  try {
    fence.check();
    done = await handler(item, answer.option ?? '', fence.signal);
  } catch (error) {
    questions.releaseDecision(item.id, token, getNow());
    const released = questions.get(item.id);
    return {
      applied: false,
      ...(released ? { item: project(released, getNow()) } : {}),
      refusal: refusal({
        code: 'DECISION_NOT_APPLIED',
        state: 'still open',
        reason: error instanceof Error ? error.message : String(error),
        next: ['Choose another action, or keep the decision as it is.'],
        status: 409,
      }),
    };
  }
  const recorded: OwnerAnswer = { option: answer.option, text: clip(done, OWNER_ITEM_LIMITS.answerTextChars) };
  const now = getNow();
  const result = questions.commitDecision(item.id, token, recorded, by, now);
  if (!result) return { applied: false, refusal: unknownRefusal(item.id) };
  const answered = project(result.entry, now);
  if (!result.applied) return { applied: false, item: answered, refusal: closedRefusal(answered) };
  emitStored(result.entry, answered);
  closed(answered);
  return { applied: true, item: answered };
}

export async function answerApprovalItem(
  actions: ApprovalActions,
  record: SharedApprovalRecord,
  answer: OwnerAnswer,
  by: OwnerAnswerSource,
  viewer: ApprovalViewer,
): Promise<OwnerAnswerOutcome> {
  const ref = record.homeNode === actions.homeNode ? record.id : formatApprovalRef({ node: record.homeNode, id: record.id });
  const item = projectApproval(record, actions.get(ref, viewer)?.reading, actions.homeNode);
  if (item.status !== 'open') return { applied: false, item, refusal: closedRefusal(item) };
  // The answer names the revision of the approval it was given to; without it nothing is answered.
  if (typeof answer.expectedRevision !== 'number' || !Number.isInteger(answer.expectedRevision)) {
    return { applied: false, item, refusal: invalidAnswerRefusal(item, 'Send expectedRevision, the revision of the approval you were shown (the item\'s revision).') };
  }
  const checked = checkOwnerAnswer(item, answer);
  if ('refusal' in checked) return { applied: false, item, refusal: checked.refusal };
  const approved = checked.answer.option === APPROVE;
  let outcome: Awaited<ReturnType<ApprovalActions['resolve']>>;
  try {
    outcome = await actions.resolve(ref, {
      approved,
      disposition: approved ? 'approved' : 'denied',
      actor: by.actor,
      actorSurface: by.surface,
      expectedRevision: answer.expectedRevision,
      ...(checked.answer.text !== undefined ? (approved ? { note: checked.answer.text } : { reason: checked.answer.text }) : {}),
    }, viewer);
  } catch (error) {
    const latest = actions.get(ref, viewer);
    return {
      applied: false,
      ...(latest ? { item: projectApproval(latest.record, latest.reading, actions.homeNode) } : {}),
      refusal: refusal({
        code: 'ANSWER_NOT_RECORDED',
        state: latest && approvalStatus(latest.record) === 'open' ? 'still open' : 'changed while answering',
        reason: `The answer was not recorded: ${error instanceof Error ? error.message : String(error)}`,
        next: ['List the inbox again; answer again if it is still open.'],
        retryable: true,
      }),
    };
  }
  if (!outcome.record) return { applied: false, refusal: outcome.applied ? unknownRefusal(ref) : outcome.refusal };
  const projected = projectApproval(outcome.record, outcome.reading ?? undefined, actions.homeNode);
  // A stale or settled answer comes back with the approval's current reading and the broker's own refusal.
  if (!outcome.applied) return { applied: false, item: projected, refusal: outcome.refusal };
  return { applied: true, item: projected };
}

/** The asking side's report on an answer. */
export function reportOwnerAnswerDelivery(
  deps: Pick<AnswerFlowDeps, 'questions' | 'now' | 'project' | 'emitStored' | 'closed'>,
  id: string,
  report: OwnerAnswerDeliveryReport,
): OwnerAnswerOutcome {
  const { questions, now: getNow, project, emitStored, closed } = deps;
  const now = getNow();
  const entry = questions.get(id);
  if (!entry) return { applied: false, refusal: unknownRefusal(id) };
  const item = project(entry, now);
  if (item.status !== 'answered' || answerSessionOf(item) === undefined) {
    return {
      applied: false,
      item,
      refusal: refusal({
        code: 'NOT_A_SESSION_ANSWER',
        state: item.status,
        reason: item.status !== 'answered' ? 'This item has no answer to deliver.' : 'This answer goes to an agent; the agent records taking it.',
        next: ['Nothing to do.'],
        status: 409,
      }),
    };
  }
  const reason = report.reason !== undefined ? clip(report.reason.trim(), 500) : undefined;
  const result = questions.recordDelivery(id, report.state, reason || undefined, now);
  if (!result) return { applied: false, refusal: unknownRefusal(id) };
  const updated = project(result.entry, now);
  if (!result.applied) {
    return {
      applied: false,
      item: updated,
      refusal: refusal({
        code: 'ALREADY_REPORTED',
        state: updated.delivery?.state ?? 'answered',
        reason: `This answer was already reported ${updated.delivery?.state ?? 'handled'}.`,
        next: ['Nothing to do; the first report stands.'],
        status: 409,
      }),
    };
  }
  emitStored(result.entry, updated);
  closed(updated);
  return { applied: true, item: updated, ...(updated.delivery ? { delivery: updated.delivery } : {}) };
}

/** Resolves when the item stops being open, whichever process closed it. */
export function waitForOwnerInboxAnswer(
  deps: {
    readonly get: (id: string) => OwnerItem | undefined;
    readonly subscribe: (listener: OwnerInboxListener) => () => void;
    readonly now: () => number;
  },
  id: string,
  signal?: AbortSignal,
): Promise<OwnerItem> {
  const current = deps.get(id);
  if (!current) return Promise.reject(new Error(`No inbox item has the id ${id}.`));
  if (current.status !== 'open') return Promise.resolve(current);
  return new Promise<OwnerItem>((resolve, reject) => {
    let unsubscribe: () => void = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void) => {
      unsubscribe();
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      settle();
    };
    const onAbort = () => finish(() => reject(signal?.reason instanceof Error ? signal.reason : new Error('Stopped waiting for the owner.')));
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    unsubscribe = deps.subscribe((item) => {
      if (item.id === id && item.status !== 'open') finish(() => resolve(item));
    });
    const since = deps.get(id);
    if (since && since.status !== 'open') { finish(() => resolve(since)); return; }
    if (current.expiresAt !== undefined) {
      timer = setTimeout(() => {
        const latest = deps.get(id);
        if (latest && latest.status !== 'open') finish(() => resolve(latest));
      }, Math.max(0, current.expiresAt - deps.now()) + 1);
      timer.unref?.();
    }
  });
}
