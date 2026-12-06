import { isClassicOperation, withConfiguredDecisionModelPolicy } from '../runtime/decision-policy.js';
import { assertSynchronousCurrent } from './reading-lifetime.js';
import type { CallOptions } from '@goodvibes/judgment/decisions';
import { readInboundMessage, type InboundReading } from './inbound-reading.js';
/**
 * Channel-reply resolution of pending work proposals.
 *
 * When the gate proposes a workstream over a channel, agreement has to be
 * answerable over that same channel, a gate that requires walking to a
 * terminal is the same friction with extra steps. This module is the
 * counterpart to approval-reply.ts and hangs off the same shared ingress
 * hook (`authorizeSurfaceIngress`), so every surface adapter gets it without
 * any per-adapter wiring.
 */
import type { ChannelIngressPolicyInput } from '../channels/index.js';
import {
  renderProposalDeclinedMessage,
  renderProposalExpiredMessage,
} from '../agents/conversation-gate.js';
import type { WorkProposalRecord, WorkProposalStore } from '../agents/work-proposal-store.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';

export type WorkProposalReplyOutcome =
  | { readonly consumed: false }
  | { readonly consumed: true; readonly action: 'accepted' | 'declined' | 'expired' | 'already-accepted' | 'start-failed' };

export interface WorkProposalReplyDeps {
  readonly readingOptions?: CallOptions | undefined;
  /** Checked once, before the answer is acted on: the proposal's route is still the one it was delivered on. */
  readonly captureProposalSource?: ((proposal: WorkProposalRecord) => () => void) | undefined;
  /**
   * The answer the message's one inbound reading already gave for `target`,
   * when ingress asked it with the message's other questions.
   */
  readonly reading?: { readonly target: WorkProposalRecord; readonly answer: InboundReading['proposal'] } | undefined;
  readonly proposals?: (Pick<WorkProposalStore, 'listPending' | 'resolve'>
    & Partial<Pick<WorkProposalStore, 'get' | 'markStarting' | 'releaseStart' | 'markStarted'>>) | undefined;
  /**
   * Start the agreed work. Called only after an affirmative reply resolved a
   * pending proposal, so the run is pre-authorized by construction and must
   * NOT be re-gated.
   */
  /** `held`: the daemon is restarting into an update; the proposal stays accepted and unstarted and starts after the restart. */
  readonly startAgreedWork: (proposal: WorkProposalRecord, note?: string) => Promise<'started' | 'held' | 'not-started'>;
  /** Send a short acknowledgement back over the proposal's own channel. */
  readonly replyOnChannel: (proposal: WorkProposalRecord, text: string) => Promise<void>;
  /** Close the held message's input when the proposal will not run. */
  readonly settleUnstartedWork?: ((proposal: WorkProposalRecord, reason: string) => Promise<void>) | undefined;
}

/**
 * Match an inbound message against the pending proposals for its surface.
 *
 * Only one delivered pending proposal on the exact source is answerable: the
 * conversation it was raised in, or for a guest's proposal the owner's
 * conversation it was put to. Owner, channel and thread are deterministic boundaries; ambiguity or a
 * different identity cannot be resolved by falling back to a recent proposal.
 * ntfy alone authenticates a topic rather than exposing a sender identity.
 * Its userless replies require the same exact nonempty topic on both sides.
 */
export function findProposalForReply(
  input: Pick<ChannelIngressPolicyInput, 'surface' | 'userId' | 'threadId' | 'channelId'>,
  pending: readonly WorkProposalRecord[],
): WorkProposalRecord | null {
  // Never fall back to another owner, channel or thread. Unidentified owners
  // cannot answer someone else's proposal. Topic-authenticated surfaces may
  // omit user IDs only when both sides omit them and the exact channel matches.
  if (!input.userId && (input.surface !== 'ntfy' || !input.channelId)) return null;
  // A guest's proposal is answered only from the owner's conversation it was
  // put to (`answerFrom`); the guest who asked can never agree to it.
  const candidates = pending.filter(record => {
    const answering = record.answerFrom;
    if (answering) {
      return answering.surfaceKind === input.surface && answering.userId === input.userId
        && answering.threadId === input.threadId && answering.channelId === input.channelId;
    }
    return record.surfaceKind === input.surface
      && record.userId === input.userId
      && record.threadId === input.threadId
      && (record.channelId ?? record.externalId) === input.channelId;
  });
  return candidates.length === 1 ? candidates[0]! : null;
}

/**
 * Consume an inbound message if it answers a pending work proposal.
 *
 * Returns `consumed: true` when the message was an answer, the adapter must
 * then neither create a chat turn nor spawn anything, because this function
 * has already done whatever the answer called for.
 */
export async function tryResolveWorkProposalReplyFromChannel(
  input: ChannelIngressPolicyInput,
  deps: WorkProposalReplyDeps,
): Promise<WorkProposalReplyOutcome> {
  return withConfiguredDecisionModelPolicy(() => resolveOwnedProposalReply(input, deps));
}

/**
 * The pending proposal a message may answer, decided in code before anything
 * is read: a delivered proposal pending on the exact conversation for the same
 * sender. Undefined when there is none.
 */
export function proposalReplyTarget(
  input: ChannelIngressPolicyInput,
  proposals: WorkProposalReplyDeps['proposals'],
): WorkProposalRecord | undefined {
  if (!proposals) return undefined;
  // Explicit authenticated button wire tokens are not conversational replies.
  if ((input.surface === 'slack' || input.surface === 'discord') && input.metadata?.interactive === true
    && /^gv:(?:approval:(?:approve|deny|claim)|run:(?:cancel|retry)):.+$/.test(input.text ?? '')) return undefined;
  // Not narrowed by surface: a guest's proposal may be answered from the owner's conversation on another one.
  return findProposalForReply(input, proposals.listPending()) ?? undefined;
}

const AGREE = /^(?:yes|y|yep|yeah|ok|okay|sure|go|go ahead|do it|start|start it|approve|approved|accept|agreed)$/;
const DECLINE = /^(?:no|n|nope|cancel|decline|stop|don't|do not|never mind|nevermind)$/;

/**
 * The answer a reply gives with no decision model in use, read by code: a
 * plain yes or no (and their usual short forms). Anything else answers
 * nothing: the message goes on as conversation and the proposal stays pending.
 */
export function proposalAnswerLiterally(text: string): InboundReading['proposal'] {
  const trimmed = text.trim();
  let end = trimmed.length;
  while (end > 0 && (trimmed[end - 1] === '.' || trimmed[end - 1] === '!')) {
    end -= 1;
  }
  const word = trimmed.slice(0, end).trim().toLowerCase();
  if (AGREE.test(word)) return 'approve';
  if (DECLINE.test(word)) return 'reject';
  return 'unsure';
}

async function resolveOwnedProposalReply(input: ChannelIngressPolicyInput, deps: WorkProposalReplyDeps): Promise<WorkProposalReplyOutcome> {
  deps.readingOptions?.signal?.throwIfAborted();
  assertSynchronousCurrent(deps.readingOptions?.beforeAttempt);
  const store = deps.proposals;
  if (!store) return { consumed: false };
  // Bind an actual delivered pending proposal BEFORE interpreting the reply.
  const target = deps.reading?.target ?? proposalReplyTarget(input, store);
  if (!target) return { consumed: false };
  const proposalCurrent = deps.captureProposalSource?.(target);
  const text = input.text ?? '';
  // With no decision model in use the reply is read literally; nothing is asked.
  // A reading the set model did not answer (failed, slow) is read literally too.
  let inboundReading: InboundReading | undefined;
  let answer: InboundReading['proposal'];
  if (isClassicOperation()) {
    answer = proposalAnswerLiterally(text);
  } else if (deps.reading?.target === target) {
    answer = deps.reading.answer;
  } else {
    inboundReading = await readInboundMessage({ message: text, proposal: { task: target.task, summary: target.summary } }, { signal: deps.readingOptions?.signal });
    answer = inboundReading.source === 'fallback' && inboundReading.proposal === 'unsure'
      ? proposalAnswerLiterally(text)
      : inboundReading.proposal;
  }
  // An unsure reading answers nothing: the message goes on as conversation and the proposal stays pending.
  if (answer === undefined || answer === 'unsure' || answer === 'message') return { consumed: false };
  // Checked once, where the answer is acted on.
  deps.readingOptions?.signal?.throwIfAborted();
  assertSynchronousCurrent(deps.readingOptions?.beforeAttempt);
  assertSynchronousCurrent(proposalCurrent);
  const reply = { decision: answer === 'reject' ? 'negative' : 'affirmative',
    ...(answer === 'steer' ? { note: text } : {}) };

  // Saved before it is acted on or acknowledged (a failed save throws, and the proposal stays open).
  const resolved = await store.resolve(target.id, reply.decision === 'affirmative' ? 'accepted' : 'declined', reply.note);
  if (!resolved) {
    // Reaped between listPending and resolve, or answered by a racing reply.
    // A racing "yes" lost to the winning one: that proposal is under way, not expired.
    const alreadyAccepted = deps.proposals?.get?.(target.id)?.status === 'accepted';
    const notice = alreadyAccepted ? `Already agreed, this is under way: ${target.summary}` : renderProposalExpiredMessage(target.summary);
    await deps.replyOnChannel(target, notice).catch((error: unknown) => {
      logger.warn('Work proposal expiry notice failed', { error: summarizeError(error) });
    });
    return { consumed: true, action: alreadyAccepted ? 'already-accepted' : 'expired' };
  }

  if (reply.decision === 'negative') {
    await deps.settleUnstartedWork?.(resolved, 'The owner declined this work.');
    await deps.replyOnChannel(resolved, renderProposalDeclinedMessage(resolved.summary)).catch((error: unknown) => {
      logger.warn('Work proposal decline notice failed', { error: summarizeError(error) });
    });
    logger.info('Work proposal declined from a channel reply', {
      surface: input.surface,
      proposalId: resolved.id,
    });
    return { consumed: true, action: 'declined' };
  }

  logger.info('Work proposal accepted from a channel reply', {
    surface: input.surface,
    proposalId: resolved.id,
    steered: Boolean(reply.note),
  });
  let started: 'started' | 'held' | 'not-started';
  try {
    // The start is claimed, and the claim saved, before the agent is started:
    // a restart from here on never starts the same agreed work a second time.
    // Null: a start already under way in this process (the boot or reopen pass) took it.
    if (store.markStarting && await store.markStarting(resolved.id) === null) return { consumed: true, action: 'accepted' };
    started = await deps.startAgreedWork(resolved, reply.note);
  } catch (error) {
    // The proposal is already terminal, so a throw here would otherwise leave
    // the owner's "yes" answered by nothing.
    logger.error('Agreed work could not be started', { proposalId: resolved.id, error: summarizeError(error) });
    // Release the proposal's held session input, as the conversation gate does for a failed start.
    await deps.settleUnstartedWork?.(resolved, 'The agreed work could not be started. Send the message again.').catch((settleError: unknown) => {
      logger.warn('Work proposal start-failure settlement failed', { proposalId: resolved.id, error: summarizeError(settleError) });
    });
    // Settled and the owner told below: it is no longer owed work.
    await store.markStarted?.(resolved.id).catch((markError: unknown) => {
      logger.warn('Work proposal start-failure could not be recorded', { proposalId: resolved.id, error: summarizeError(markError) });
    });
    await deps.replyOnChannel(resolved, `Could not start: ${resolved.summary}. Please send the request again.`).catch((noticeError: unknown) => {
      logger.warn('Work proposal start-failure notice failed', { error: summarizeError(noticeError) });
    });
    return { consumed: true, action: 'start-failed' };
  }
  // Started (or settled as not started) is saved with an awaited write; held gives the claim back for after
  // the restart. A failed save leaves the claim, so a restart settles it as interrupted and never runs it twice.
  await (started === 'held' ? store.releaseStart?.(resolved.id) : store.markStarted?.(resolved.id))?.catch((markError: unknown) => {
    logger.warn('Agreed work start could not be recorded', { proposalId: resolved.id, error: summarizeError(markError) });
  });
  return { consumed: true, action: 'accepted' };
}
