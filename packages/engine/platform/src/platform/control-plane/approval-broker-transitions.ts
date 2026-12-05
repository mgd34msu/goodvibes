import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { buildDurableRuleForDecision, compileRules, type CompiledRuleMatch, type RememberTier } from '../permissions/approval-rules.js';
import type { AskPresentation } from '../permissions/ask-presentation.js';
import type { PermissionPromptRequest } from '../permissions/prompt.js';
import { projectIdentity, type UserPermissionRuleStore } from '../permissions/user-rule-store.js';
import { logger } from '../utils/logger.js';
import {
  actorOf,
  BROKER_ACTOR,
  buildAudit,
  failureText,
  isSettledWording,
  raisedOverWire,
  renamedIn,
  settledPresentation,
  unwordedSettlement,
  withPresentation,
} from './approval-broker-codec.js';
import type { OwnerApprovalAuthority, ResolveSharedApprovalInput } from './approval-broker-owner.js';
import type { PendingApprovalEntry } from './approval-broker-raise.js';
import type {
  ApprovalListener,
  ApprovalPublisher,
  PlannedTransition,
  SettledApprovalWording,
  SharedApprovalRecord,
  SharedApprovalStatus,
} from './approval-broker-types.js';
import {
  adminApprovalViewer,
  approvalLifecycle,
  approvalRefusal,
  isOpenApprovalStatus,
  readApproval,
  type ApprovalCause,
  type ApprovalHold,
  type ApprovalRequester,
  type ApprovalTransition,
  type TransitionRequest,
} from './approval-lifecycle.js';

/**
 * Set while an approved change runs inside its approval's write unit. Every
 * approval write checks it first: a write made by the change itself would wait
 * for the unit that is waiting for the change, so it is refused at once,
 * naming the handler (APPROVAL_WRITE_IN_APPROVED_CHANGE), never left waiting.
 */
export const approvedChangeScope = new AsyncLocalStorage<{ readonly approvalId: string; readonly handler: string }>();

export function refuseInsideApprovedChange(): void {
  const running = approvedChangeScope.getStore();
  if (!running) return;
  throw Object.assign(new Error(`The approved-change handler "${running.handler}" of ${running.approvalId} tried to write an approval while its own approval was being applied. `
    + 'That write would wait for the approval it is part of, so it was refused; nothing was written. The handler must not raise, answer or change approvals.'),
  { code: 'APPROVAL_WRITE_IN_APPROVED_CHANGE', status: 500 });
}

/** An owner decision that was written but whose capability went stale before it took effect. */
export class OwnerDecisionStaleError extends Error {
  constructor(approvalId: string, cause: unknown) {
    super(`The owner decision on ${approvalId} is no longer current.`, { cause });
    this.name = 'OwnerDecisionStaleError';
  }
}

export type ApprovalPresenterFn = (request: PermissionPromptRequest, sessionId?: string | undefined) => AskPresentation;
export type AskerNameResolverFn = (principalId: string, kept: string) => string | undefined;

/**
 * The record as it is shown now: an open question raised by a caller the daemon named (`outside-caller`) names it as
 * it is called now (a device renamed since it asked); a settled question, and an asker that is gone, keep the name
 * kept at ask time.
 */
export function buildShownApprovalRecord(
  record: SharedApprovalRecord,
  askerName: AskerNameResolverFn | null,
): SharedApprovalRecord {
  const attribution = record.request.attribution;
  if (askerName === null || attribution?.kind !== 'outside-caller' || !isOpenApprovalStatus(record.status)) return record;
  let now: string | undefined;
  try { now = askerName(attribution.principalId, attribution.name); } catch { now = undefined; }
  if (now === undefined || now === attribution.name) return record;
  return { ...record, request: { ...record.request, attribution: { ...attribution, name: now } } };
}

export function buildApprovalPresentation(
  given: SharedApprovalRecord,
  presenter: ApprovalPresenterFn | null,
  askerName: AskerNameResolverFn | null,
  full = false,
): AskPresentation | undefined {
  if (presenter === null) return undefined;
  const shown = buildShownApprovalRecord(given, askerName);
  // The asker's kept name also stands in words its arguments carry for the card (a caller's file, where a result
  // goes): shown with the name it has now too. Display only; the arguments the call runs with are never changed.
  const kept = given.request.attribution?.kind === 'outside-caller' ? given.request.attribution.name : undefined;
  const now = shown.request.attribution?.kind === 'outside-caller' ? shown.request.attribution.name : undefined;
  const record = kept !== undefined && now !== undefined && kept !== now
    ? { ...shown, request: { ...shown.request, args: renamedIn(shown.request.args, kept, now) } } : shown;
  try {
    const settled = record.metadata['wording'];
    // A settled ask reads as it was asked: its kept words, never words rebuilt from withheld arguments.
    const presentation = isSettledWording(settled) && !isOpenApprovalStatus(record.status)
      ? { ...presenter(record.request, record.sessionId), ...settledPresentation(settled) }
      : presenter(record.request, record.sessionId);
    // Compact: the details (arguments, checklist) stay for the read of one record (ask-presentation.ts compactAskPresentation).
    return full ? presentation : { ...presentation, details: [] };
  } catch (error) {
    logger.debug('An approval could not be worded; it is sent without its words', { approvalId: record.id, error: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

/**
 * The words a settled record keeps (metadata.wording): the question, subject
 * and consequence as the person who decided saw them, worded from the open
 * record while its arguments are still held.
 */
function keepApprovalWording(
  current: SharedApprovalRecord,
  to: SharedApprovalStatus,
  at: number,
  presentationOf: (record: SharedApprovalRecord) => AskPresentation | undefined,
): Record<string, unknown> {
  if (isSettledWording(current.metadata['wording'])) return current.metadata;
  const shown = presentationOf(current);
  const wording: SettledApprovalWording = shown
    ? {
      title: shown.title,
      question: shown.question,
      ...(shown.subject ? { subject: { kind: shown.subject.kind, lines: shown.subject.lines.slice(0, 5).map((line) => line.slice(0, 200)) } } : {}),
      ...(shown.consequence ? { consequence: shown.consequence.text } : {}),
    }
    : unwordedSettlement(to, at);
  return { ...current.metadata, wording };
}

/** The record after one transition: revision + 1, updated now, one audit entry. */
function nextApprovalRecord(
  current: SharedApprovalRecord,
  transition: ApprovalTransition,
  now: number,
  presentationOf: (record: SharedApprovalRecord) => AskPresentation | undefined,
  cause?: ApprovalCause,
  requester?: ApprovalRequester,
): SharedApprovalRecord {
  // Every write moves the sequence; only a change of what can be decided moves the revision.
  const decides = transition.to !== 'updated' && transition.to !== 'released';
  const settles = transition.to === 'approved' || transition.to === 'denied' || transition.to === 'cancelled' || transition.to === 'expired';
  const base = {
    ...current,
    revision: decides ? current.revision + 1 : current.revision,
    sequence: current.sequence + 1,
    updatedAt: now,
    ...(settles ? { metadata: keepApprovalWording(current, transition.to, now, presentationOf) } : {}),
  };
  switch (transition.to) {
    case 'claimed':
      return {
        ...base,
        status: 'claimed',
        claimedBy: transition.actor.id,
        claimedAt: now,
        audit: [...current.audit, buildAudit('claimed', transition.actor.id, transition.actor.surface, transition.note, transition.actor.node)],
      };
    case 'approved':
    case 'denied':
      return {
        ...base,
        status: transition.to,
        resolvedAt: now,
        resolvedBy: transition.actor.id,
        decision: transition.decision,
        ...(cause !== undefined ? { cause } : {}),
        audit: [...current.audit, buildAudit(transition.to, transition.actor.id, transition.actor.surface, transition.note, transition.actor.node)],
      };
    case 'cancelled':
      return {
        ...base,
        status: 'cancelled',
        resolvedAt: now,
        resolvedBy: transition.actor.id,
        cause: transition.cause,
        decision: { approved: false, remember: false, disposition: 'cancelled' },
        audit: [...current.audit, buildAudit('cancelled', transition.actor.id, transition.actor.surface, transition.note, transition.actor.node)],
      };
    case 'expired':
      return {
        ...base,
        status: 'expired',
        resolvedAt: now,
        resolvedBy: BROKER_ACTOR.id,
        cause: transition.cause,
        decision: { approved: false, remember: false, disposition: 'expired' },
        audit: [...current.audit, buildAudit('expired', BROKER_ACTOR.id, BROKER_ACTOR.surface, transition.note)],
      };
    case 'updated': {
      const holds: ApprovalRequester | undefined = transition.addHold === undefined ? requester
        : { kind: 'wire', holds: [...(current.requester.kind === 'wire' ? current.requester.holds : []), transition.addHold] };
      return {
        ...base,
        metadata: { ...current.metadata, ...(transition.metadata ?? {}) },
        ...(holds !== undefined ? { requester: holds } : {}),
        audit: [...current.audit, buildAudit('updated', transition.actor.id, transition.actor.surface, transition.note, transition.actor.node)],
      };
    }
    case 'released':
      // Planned by planSidewaysTransition into `updated` (and `cancelled`); never built directly.
      return { ...base, ...(requester !== undefined ? { requester } : {}) };
  }
}

/** `updated` and `released`: no status move of their own (a last release of an open ask also cancels it). */
function planSidewaysTransition(
  request: TransitionRequest,
  current: SharedApprovalRecord,
  transition: Extract<ApprovalTransition, { to: 'updated' | 'released' }>,
  now: number,
  presentationOf: (record: SharedApprovalRecord) => AskPresentation | undefined,
): PlannedTransition {
  const open = isOpenApprovalStatus(current.status);
  if (transition.to === 'updated') {
    if (transition.addHold !== undefined && !open) return { request, current, refusal: approvalRefusal('APPROVAL_SETTLED', current) };
    return { request, current, next: nextApprovalRecord(current, transition, now, presentationOf) };
  }
  const requester = current.requester;
  if (requester.kind !== 'wire') {
    // Nothing tracks who holds it: leaving it cancels it while it is open.
    if (!open) return { request, current, refusal: approvalRefusal('APPROVAL_SETTLED', current) };
    return { request, current, next: nextApprovalRecord(current, { to: 'cancelled', actor: transition.actor, cause: 'requester-left', note: transition.note }, now, presentationOf) };
  }
  const hold = transition.holdId !== undefined
    ? requester.holds.find((entry) => entry.id === transition.holdId)
    : requester.holds.find((entry) => entry.releasedAt === undefined);
  if (!hold || hold.releasedAt !== undefined) {
    return { request, current, refusal: approvalRefusal('APPROVAL_SETTLED', current, 'That hold was already given up; nothing changed.') };
  }
  const holds: ApprovalHold[] = requester.holds.map((entry) => (entry === hold ? { ...entry, releasedAt: now } : entry));
  const released = nextApprovalRecord(
    current,
    { to: 'updated', actor: transition.actor, note: transition.note ?? (open ? 'the asking surface left' : 'the asking surface received the answer') },
    now,
    presentationOf,
    undefined,
    { kind: 'wire', holds },
  );
  // Another surface that raised it still waits: it stays open for them.
  if (!open || holds.some((entry) => entry.releasedAt === undefined)) return { request, current, next: released };
  const cancelled = nextApprovalRecord(released, { to: 'cancelled', actor: transition.actor, cause: 'requester-left', note: 'every surface that asked stopped waiting' }, now, presentationOf);
  return { request, current, next: { ...cancelled, sequence: current.sequence + 1 } };
}

/** Decide, without writing, what one request does to its record. Synchronous: it runs inside the write unit. */
export function planApprovalTransition(deps: {
  readonly request: TransitionRequest;
  readonly working: ReadonlyMap<string, SharedApprovalRecord>;
  readonly approvals: ReadonlyMap<string, SharedApprovalRecord>;
  readonly pendingResolvers: ReadonlyMap<string, PendingApprovalEntry>;
  readonly ownerApprovals: OwnerApprovalAuthority;
  readonly presentationOf: (record: SharedApprovalRecord) => AskPresentation | undefined;
  readonly cause?: ApprovalCause | undefined;
}): PlannedTransition {
  const { request, working, approvals, pendingResolvers, ownerApprovals, presentationOf, cause } = deps;
  const current = working.get(request.id) ?? approvals.get(request.id) ?? null;
  const transition = request.transition;
  if (!current) return { request, current, refusal: approvalRefusal('UNKNOWN_APPROVAL', null) };
  const now = Date.now();
  const open = isOpenApprovalStatus(current.status);
  if (transition.to === 'updated' || transition.to === 'released') {
    if (request.expectedRevision !== undefined && request.expectedRevision !== current.revision) {
      return { request, current, refusal: approvalRefusal('APPROVAL_CHANGED', current) };
    }
    return planSidewaysTransition(request, current, transition, now, presentationOf);
  }
  if (!open) return { request, current, refusal: approvalRefusal('APPROVAL_SETTLED', current) };
  if (request.expectedRevision !== undefined && request.expectedRevision !== current.revision) {
    return { request, current, refusal: approvalRefusal('APPROVAL_CHANGED', current) };
  }
  const check = approvalLifecycle.check(current.status, transition.to);
  if (!check.ok) return { request, current, refusal: approvalRefusal('ILLEGAL_TRANSITION', current, check.reason) };
  // The deadline is rechecked at the write, not only when the call arrived.
  if (transition.to !== 'expired' && current.expiresAt !== undefined && current.expiresAt <= now) {
    const next = nextApprovalRecord(current, { to: 'expired', cause: 'deadline', note: 'its deadline passed before an action on it was applied' }, now, presentationOf);
    return { request, current, next, refusal: approvalRefusal('APPROVAL_EXPIRED', next) };
  }
  if ((transition.to === 'approved' || transition.to === 'denied') && pendingResolvers.get(current.id)?.retired) {
    const next = nextApprovalRecord(current, { to: 'cancelled', actor: BROKER_ACTOR, cause: 'requester-left', note: 'all requesting consumers cancelled' }, now, presentationOf);
    return { request, current, next, refusal: approvalRefusal('APPROVAL_SETTLED', next, 'Everyone who asked stopped waiting, so it was cancelled; nothing was decided.') };
  }
  let ownerCheck: (() => void) | undefined;
  if (transition.to === 'approved' && current.requiresOwnerDecision) {
    try {
      ownerCheck = ownerApprovals.check(current, transition.decision, transition.ownerProof);
    } catch {
      return { request, current, refusal: approvalRefusal('OWNER_DECISION_REQUIRED', current) };
    }
  }
  const next = nextApprovalRecord(current, transition, now, presentationOf, cause);
  return {
    request,
    current,
    next,
    ...(transition.to === 'approved' && transition.withheldAnswer !== undefined ? { withheldAnswer: transition.withheldAnswer } : {}),
    ...(ownerCheck !== undefined ? { ownerCheck } : {}),
  };
}

/**
 * The rule this answer asks to keep, as the gate keeps it (PermissionManager rememberReply).
 */
export function buildRememberedRule(deps: {
  readonly ruleStore: Pick<UserPermissionRuleStore, 'remember'> | undefined;
  readonly presenter: ApprovalPresenterFn | null;
  readonly approval: SharedApprovalRecord;
  readonly tier: RememberTier | undefined;
  readonly approved: boolean;
  readonly answeredArgs: Record<string, unknown> | undefined;
}): (() => Promise<void>) | undefined {
  const { ruleStore: store, presenter, approval, tier, approved, answeredArgs } = deps;
  const request = approval.request;
  if (!store || tier === undefined || tier === 'session') return undefined;
  // A record raised over the wire is never remembered: what it asks, and for whom, is the caller's word.
  if (raisedOverWire(approval)) return undefined;
  if (!request.rememberOptions?.some((option) => option.tier === tier) || approval.metadata['deviceCapability'] !== undefined) return undefined;
  if (answeredArgs !== undefined && !isDeepStrictEqual(answeredArgs, request.args)) return undefined;
  const project = request.workingDirectory;
  if (!project) return undefined;
  const rule = buildDurableRuleForDecision({
    toolName: request.tool,
    args: request.args,
    tier,
    effect: approved ? 'allow' : 'deny',
    ...(approved && request.ownerOnly ? { ownerOnly: request.ownerOnly } : {}),
  });
  if (!rule) return undefined;
  // With the session that asked and its title as the card named it, so Rules names it (a runner by its task, a chat by its title).
  let madeIn: string | undefined;
  try { madeIn = approval.sessionId !== undefined ? presenter?.(request, approval.sessionId).origin?.sessionTitle : undefined; } catch { madeIn = undefined; }
  return () => store.remember({
    rule,
    tier,
    tool: request.tool,
    createdAt: Date.now(),
    project: projectIdentity(project),
    ...(approval.sessionId !== undefined ? { session: approval.sessionId } : {}),
    ...(madeIn ? { madeIn } : {}),
  });
}

/**
 * A generalizing remember tier answers more than this one ask: every queued
 * ask the remembered decision covers (same rule match) is settled with the
 * same verdict, in one write.
 */
export async function sweepRememberedApprovals(deps: {
  readonly approval: SharedApprovalRecord;
  readonly input: ResolveSharedApprovalInput;
  readonly approved: boolean;
  readonly approvals: ReadonlyMap<string, SharedApprovalRecord>;
  readonly pendingResolvers: ReadonlyMap<string, PendingApprovalEntry>;
  readonly commit: (requests: readonly TransitionRequest[], cause: ApprovalCause) => Promise<unknown>;
}): Promise<void> {
  const { approval, input, approved, approvals, pendingResolvers, commit } = deps;
  const rule = buildDurableRuleForDecision({
    toolName: approval.request.tool,
    args: approval.request.args,
    tier: input.rememberTier!,
    effect: approved ? 'allow' : 'deny',
    // An allow given to an owner-only item is remembered as that item's answer, as the gate keeps it.
    ...(approved && approval.request.ownerOnly ? { ownerOnly: approval.request.ownerOnly } : {}),
  });
  if (!rule) return;
  const lookup = compileRules([rule]);
  const swept: TransitionRequest[] = [];
  for (const candidate of [...approvals.values()]) {
    if (candidate.id === approval.id || !isOpenApprovalStatus(candidate.status)) continue;
    // A wire record is answered only by its own answer, never by a rule remembered on another.
    if (raisedOverWire(candidate)) continue;
    if (approved && candidate.requiresOwnerDecision) continue;
    // The gate's rule for an owner-only item (gate/classify.ts): only an allow given to that
    // same item settles it. An ask that offers nothing to remember is answered one call at a time.
    if (approved && candidate.request.ownerOnly !== undefined && candidate.request.ownerOnly !== rule.ownerOnly) continue;
    if (approved && candidate.request.rememberOptions?.length === 0) continue;
    // A remembered rule belongs to the project it was made in, so it answers only that project's asks.
    if (candidate.request.workingDirectory !== approval.request.workingDirectory) continue;
    if (pendingResolvers.get(candidate.id)?.retired) continue;
    // A device grant is for one capability on one device; the tool-wide rule behind it must not answer other device asks.
    if ((candidate.metadata['deviceCapability'] !== undefined || approval.metadata['deviceCapability'] !== undefined)
      && (candidate.metadata['deviceNodeId'] !== approval.metadata['deviceNodeId']
        || candidate.metadata['deviceCapability'] !== approval.metadata['deviceCapability'])) continue;
    const stillWaiting = (): void => {
      if (approvals.get(candidate.id) !== candidate || pendingResolvers.get(candidate.id)?.retired) {
        throw new Error('Remembered approval candidate is no longer pending');
      }
    };
    let covered: CompiledRuleMatch | null;
    try {
      covered = await lookup.match(candidate.request.tool, candidate.request.args, {
        projectRoot: candidate.request.workingDirectory,
        signal: pendingResolvers.get(candidate.id)?.promptController?.signal,
        assertCurrent: stillWaiting,
      });
    } catch (error) {
      if (approvals.get(candidate.id) !== candidate || pendingResolvers.get(candidate.id)?.retired) continue;
      throw error;
    }
    if (!covered) continue;
    swept.push({
      id: candidate.id,
      // The candidate as it was matched: one that moved since is refused and left alone.
      expectedRevision: candidate.revision,
      transition: {
        to: approved ? 'approved' : 'denied',
        actor: actorOf(input),
        decision: { approved, disposition: 'remembered', ...(input.reason !== undefined ? { reason: input.reason } : {}) },
        note: `covered by remembered ${input.rememberTier} decision on ${approval.id}`,
      },
    });
  }
  if (swept.length === 0) return;
  // The decision itself is already durable and reported applied; a failed
  // write of the swept asks leaves them waiting, which is not an error here.
  await commit(swept, 'remembered-rule').catch((error: unknown) => {
    logger.warn('Remembered approval sweep not written; the covered asks are still waiting', { approvalId: approval.id, error: failureText(error) });
  });
}

export function publishApprovalUpdate(deps: {
  readonly approval: SharedApprovalRecord;
  readonly publisher: ApprovalPublisher | null;
  readonly listeners: ReadonlySet<ApprovalListener>;
  readonly shownRecord: (record: SharedApprovalRecord) => SharedApprovalRecord;
  readonly presentationOf: (record: SharedApprovalRecord) => AskPresentation | undefined;
}): void {
  const { approval, publisher, listeners, shownRecord, presentationOf } = deps;
  try {
    const now = Date.now();
    publisher?.publishEvent('approval-update', {
      // As shown now: an open question's asker by the name it has now (shownRecord).
      approval: shownRecord(approval),
      // The reading for an admin who may answer: what is waiting, the deadline, the decision and its receipt.
      reading: readApproval(approval, adminApprovalViewer(approval.homeNode), now),
      // The ask's words while it waits, so a surface draws the card from the frame alone.
      ...(isOpenApprovalStatus(approval.status) ? withPresentation(presentationOf(approval)) : {}),
      createdAt: now,
    });
  } catch (error) {
    logger.warn('Approval update not published', { approvalId: approval.id, error: error instanceof Error ? error.message : String(error) });
  }
  try {
    publisher?.publishSurfaceMessage({
      surface: 'web',
      title: isOpenApprovalStatus(approval.status) ? 'Approval required' : 'Approval resolved',
      body: `${approval.request.tool}: ${approval.request.analysis.summary}`,
      level: approval.status === 'approved'
        ? 'success'
        : approval.status === 'denied' || approval.status === 'expired'
          ? 'warn'
          : 'info',
      metadata: {
        approvalId: approval.id,
        status: approval.status,
        revision: approval.revision,
        callId: approval.callId,
        sessionId: approval.sessionId,
        routeId: approval.routeId,
      },
    });
  } catch (error) {
    logger.warn('Approval surface message not published', { approvalId: approval.id, error: error instanceof Error ? error.message : String(error) });
  }
  for (const listener of listeners) {
    try {
      listener(approval);
    } catch {
      // Listener failures do not block approval creation.
    }
  }
}
