import type { AskPresentation } from '../permissions/ask-presentation.js';
import type { RecordLog } from '../state/record-log.js';
import type { StoreWriteQueue } from '../state/store-write-queue.js';
import {
  denyDirection,
  failureText,
  TERMINAL_APPROVAL_STATUSES,
  withRelayRequestId,
} from './approval-broker-codec.js';
import type { OwnerApprovalAuthority } from './approval-broker-owner.js';
import type { PendingApprovalEntry } from './approval-broker-raise.js';
import { appendApprovalRecords, pruneTerminalApprovals } from './approval-broker-storage.js';
import {
  approvedChangeScope,
  OwnerDecisionStaleError,
  planApprovalTransition,
  refuseInsideApprovedChange,
} from './approval-broker-transitions.js';
import type {
  ApprovedChange,
  CommitSteps,
  PlannedTransition,
  SharedApprovalRecord,
} from './approval-broker-types.js';
import type { SharedApprovalDecision } from './approval-disposition.js';
import {
  approvalRefusal,
  type ApprovalCause,
  type TransitionOutcome,
  type TransitionRequest,
} from './approval-lifecycle.js';

export interface CommitApprovalDeps {
  readonly writes: StoreWriteQueue;
  readonly getLog: () => RecordLog<Record<string, unknown>> | null;
  readonly approvals: Map<string, SharedApprovalRecord>;
  readonly unsaved: Set<string>;
  readonly pendingResolvers: ReadonlyMap<string, PendingApprovalEntry>;
  readonly ownerApprovals: OwnerApprovalAuthority;
  readonly approvedEffects: Map<string, ApprovedChange>;
  readonly presentationOf: (record: SharedApprovalRecord) => AskPresentation | undefined;
  readonly resolvePending: (approvalId: string, recorded: SharedApprovalDecision, withheldAnswer?: string) => void;
  readonly publish: (approval: SharedApprovalRecord) => void;
}

/**
 * The one transition commit path, serialized inside `writes`.
 * Checks, applies remembered rules and approved effects, appends to the log,
 * updates in-memory state, resolves waiters, and publishes updates.
 */
export async function commitApprovalTransitions(
  deps: CommitApprovalDeps,
  requests: readonly TransitionRequest[],
  cause?: ApprovalCause,
  steps: CommitSteps = {},
): Promise<TransitionOutcome[]> {
  refuseInsideApprovedChange();
  const { keep, effect, relayRequestId } = steps;
  const planned: PlannedTransition[] = [];
  const ended: {
    failed?: { readonly error: unknown };
    notKept?: { readonly error: unknown };
    notApplied?: { readonly error: unknown };
    staleOwner?: OwnerDecisionStaleError;
  } = {};
  let effectRan = false;
  let ruleKept = false;
  const committed: PlannedTransition[] = [];

  await deps.writes.run(async () => {
    const working = new Map<string, SharedApprovalRecord>();
    for (const request of requests) {
      let plan = planApprovalTransition({
        request,
        working,
        approvals: deps.approvals,
        pendingResolvers: deps.pendingResolvers,
        ownerApprovals: deps.ownerApprovals,
        presentationOf: deps.presentationOf,
        cause,
      });
      if (relayRequestId !== undefined && plan.next && plan.refusal === undefined) plan = { ...plan, next: withRelayRequestId(plan.next, relayRequestId) };
      planned.push(plan);
      if (plan.next) working.set(plan.next.id, plan.next);
    }
    const changing = planned.filter((plan) => plan.next !== undefined);
    if (changing.length === 0) return;
    for (const plan of changing) {
      try {
        plan.ownerCheck?.();
      } catch (error) {
        deps.ownerApprovals.settle(plan.request.id);
        throw error;
      }
    }
    // The answer is recorded only once the rule it remembers is saved.
    if (keep && changing.some((plan) => plan.refusal === undefined && (plan.next!.status === 'approved' || plan.next!.status === 'denied'))) {
      try {
        await keep();
        ruleKept = true;
      } catch (error) {
        ended.notKept = { error };
        for (const plan of changing) if (plan.ownerCheck) deps.ownerApprovals.settle(plan.request.id);
        return;
      }
    }
    // The approved change is put in effect before the approval is recorded.
    if (effect && changing.some((plan) => plan.refusal === undefined && plan.next!.status === 'approved')) {
      const approvalId = changing.find((plan) => plan.next!.status === 'approved')!.request.id;
      try {
        await approvedChangeScope.run({ approvalId, handler: effect.handler }, effect.run);
        effectRan = true;
      } catch (error) {
        ended.notApplied = { error };
        for (const plan of changing) if (plan.ownerCheck) deps.ownerApprovals.settle(plan.request.id);
        return;
      }
    }
    pruneTerminalApprovals(deps.approvals);
    try {
      await appendApprovalRecords({
        log: deps.getLog(),
        approvals: deps.approvals,
        unsaved: deps.unsaved,
        records: changing.map((plan) => plan.next!),
      });
    } catch (error) {
      ended.failed = { error };
      if (effectRan) {
        for (const plan of changing) {
          if (plan.next?.status === 'approved' && deps.approvedEffects.get(plan.request.id) === effect) deps.approvedEffects.delete(plan.request.id);
        }
      }
      // Deny direction: a refusal can never do what nobody agreed to, so its
      // waiters are refused and the record moves in memory; the next write saves it.
      for (const plan of changing) {
        if (!plan.next || !denyDirection(plan.next.status)) continue;
        deps.approvals.set(plan.next.id, plan.next);
        deps.unsaved.add(plan.next.id);
        committed.push(plan);
      }
      for (const plan of changing) if (plan.ownerCheck) deps.ownerApprovals.settle(plan.request.id);
      return;
    }
    for (const plan of changing) {
      if (plan.ownerCheck) {
        try {
          plan.ownerCheck();
        } catch (error) {
          ended.staleOwner = new OwnerDecisionStaleError(plan.request.id, error);
          continue;
        }
      }
      deps.approvals.set(plan.next!.id, plan.next!);
      committed.push(plan);
    }
  });

  for (const plan of committed) {
    const next = plan.next!;
    if (TERMINAL_APPROVAL_STATUSES.has(next.status) && next.decision) deps.resolvePending(next.id, next.decision, plan.withheldAnswer);
    deps.publish(next);
  }
  if (ended.staleOwner) throw ended.staleOwner;
  if (ended.notKept) {
    const failure = ended.notKept.error;
    throw Object.assign(
      new Error(`Your choice to remember this answer could not be saved (${failureText(failure)}). Nothing was decided: the ask is still waiting; answer it again, or answer it without remembering.`, { cause: failure }),
      { code: 'REMEMBER_NOT_SAVED', status: 500 },
    );
  }
  if (ended.notApplied) {
    const failure = ended.notApplied.error;
    throw Object.assign(
      new Error(`The approved change could not be put in effect (${failureText(failure)}). Nothing was decided: the ask is still waiting; answer it again, or deny it.`, { cause: failure }),
      { code: 'APPROVED_NOT_APPLIED', status: 500 },
    );
  }
  if (ended.failed) {
    const failure = ended.failed.error;
    const plan = planned.find((entry) => entry.next !== undefined);
    const id = plan?.request.id ?? requests[0]?.id ?? 'the approval';
    const ruleInForce = ruleKept && plan?.next !== undefined && !denyDirection(plan.next.status);
    if (effectRan || ruleInForce) {
      const inForce = [
        ...(effectRan ? [`the approved change to ${id} is in effect`] : []),
        ...(ruleInForce ? ['the rule you chose to remember is saved and in force'] : []),
      ].join(' and ');
      throw new Error(`${inForce.charAt(0).toUpperCase()}${inForce.slice(1)}, but the approval itself could not be saved (${failureText(failure)}). The ask still shows as waiting; approve it again to record it.`, { cause: failure });
    }
    if (plan?.next && denyDirection(plan.next.status)) {
      throw new Error(`The ${plan.next.status === 'denied' ? 'denial' : plan.next.status === 'expired' ? 'expiry' : 'cancellation'} of ${id} was applied and the waiting call was refused, but it could not be saved (${failureText(failure)}). It is saved with the next approvals write.`, { cause: failure });
    }
    throw new Error(`The change to ${id} could not be saved (${failureText(failure)}). Nothing changed: the ask is as it was; act on it again.`, { cause: failure });
  }
  return planned.map((plan): TransitionOutcome => {
    if (plan.refusal) return { applied: false, record: deps.approvals.get(plan.request.id) ?? plan.current, refusal: plan.refusal };
    if (!plan.next || !committed.includes(plan)) {
      return { applied: false, record: deps.approvals.get(plan.request.id) ?? plan.current, refusal: approvalRefusal('APPROVAL_CHANGED', plan.current) };
    }
    return { applied: true, record: plan.next };
  });
}
