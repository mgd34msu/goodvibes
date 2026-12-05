import type { OperatorMethodInput, OperatorMethodOutput } from '@goodvibes/engine/contracts';
import { invokeGatewayMethod, invokeOperator } from './transport';

// ─── Approvals (approvals.*) ─────────────────────────────────────────────────

/**
 * One edit hunk of an `edit`-tool approval's `request.args.edits` array, as the
 * platform's approval-hunk-apply.ts reads it (lib/approvals.ts). A request whose args
 * are not edit-shaped has no hunks to render.
 */
export interface ApprovalEditHunk {
  readonly path: string;
  readonly find: string;
  readonly replace: string;
  readonly id?: string;
}

type ContractApprovalRecord = OperatorMethodOutput<'approvals.list'>['approvals'][number];
type ContractApprovalRequest = ContractApprovalRecord['request'];

export type ApprovalAttribution = NonNullable<ContractApprovalRequest['attribution']>;
export type ApprovalAnalysis = ContractApprovalRequest['analysis'];
export type ApprovalRememberOption = NonNullable<ContractApprovalRequest['rememberOptions']>[number];
export type ApprovalRequest = ContractApprovalRequest;
export type ApprovalDecision = NonNullable<ContractApprovalRecord['decision']>;
export type ApprovalStatus = ContractApprovalRecord['status'];
export type ApprovalAuditRecord = ContractApprovalRecord['audit'][number];
export type ApprovalRecord = ContractApprovalRecord;
/** What the broker recorded for the decision: the tier, whether the reason was stored, whether modifiedArgs reached the run. */
export type ApprovalRecordedOutcome = NonNullable<OperatorMethodOutput<'approvals.approve'>['recorded']>;
/** The reply of approvals.approve, deny, claim and cancel (one shape for all four). */
export type ApprovalActionResult = OperatorMethodOutput<'approvals.approve'>;

/**
 * Optional per-hunk selection and remember tier for `approvals.approve`. Omitting
 * `selectedHunks` approves the whole request; when present the daemon filters the
 * approval's own edit list to those indices, so the web UI only ever sends indices.
 */
export type ApprovalApproveInput = Omit<OperatorMethodInput<'approvals.approve'>, 'approvalId' | 'rememberTier'> & {
  /** A tier from the approval's own remember options; checked against the contract's tiers before sending. */
  readonly rememberTier?: string;
};

type ApprovalRememberTier = NonNullable<OperatorMethodInput<'approvals.approve'>['rememberTier']>;
const APPROVAL_REMEMBER_TIERS: readonly ApprovalRememberTier[] = ['session', 'exact', 'command-class', 'path', 'tool'];

/** The approve body: the contract's input, with an unknown remember tier refused before anything is sent. */
function approveInput(approvalId: string, input: ApprovalApproveInput): OperatorMethodInput<'approvals.approve'> {
  // The owner pressed approve: say so, so a decision that must be the owner's own (trusting a workspace) counts it.
  const { rememberTier, ...rest } = input;
  if (rememberTier === undefined) return { ...rest, approvalId, disposition: 'approved' };
  const tier = APPROVAL_REMEMBER_TIERS.find((candidate) => candidate === rememberTier);
  if (!tier) throw new Error(`This daemon offers no remember tier "${rememberTier}"; nothing was approved. Choose another remember option.`);
  return { ...rest, approvalId, disposition: 'approved', rememberTier: tier };
}

/** Optional deny payload: `note` rides the audit trail; `reason` is the broker's structured user-declined feedback. */
export type ApprovalDenyInput = Pick<OperatorMethodInput<'approvals.deny'>, 'expectedRevision' | 'note' | 'reason'>;

/** One durable approval rule (permissions.rules.list): a remembered decision at a generalizing tier. Deleting it hands matching calls back to the permission mode: an allow rule's calls may prompt again, a deny rule's calls are no longer refused by it. */
export type PermissionRuleRecord = OperatorMethodOutput<'permissions.rules.list'>['rules'][number];

// approvals.*: the TOutput below is the contract's reply with the exec-prompt
// attribution added (see ApprovalRecord).
export const approvalsClient = {
  // `approvalId` reads that one approval as it stands now (its revision included).
  list: (input: OperatorMethodInput<'approvals.list'> = {}) => invokeOperator('approvals.list', input),
  // selectedHunks: an index array into the pending approval's own
  // edit list. Omit it to approve the whole request. The daemon computes
  // modifiedArgs server-side, this call never carries a computed diff.
  // Each answer names the revision it was made against: one that moved meanwhile is refused with how it stands now.
  approve: async (approvalId: string, input: ApprovalApproveInput) =>
    invokeOperator('approvals.approve', approveInput(approvalId, input)),
  cancel: (approvalId: string, input: Pick<OperatorMethodInput<'approvals.cancel'>, 'expectedRevision'> = {}) =>
    invokeOperator('approvals.cancel', { approvalId, ...input }),
  claim: (approvalId: string, input: Pick<OperatorMethodInput<'approvals.claim'>, 'expectedRevision'>) =>
    invokeOperator('approvals.claim', { approvalId, ...input }),
  // deny sends the optional text as `note` (the audit trail) and `reason` (the
  // broker's structured user-declined feedback); `recorded.reasonStored` reports
  // whether the reason was kept.
  deny: (approvalId: string, input: ApprovalDenyInput) =>
    invokeOperator(
      'approvals.deny',
      { approvalId, disposition: 'denied', expectedRevision: input.expectedRevision, ...(input.note ? { note: input.note } : {}), ...(input.reason ? { reason: input.reason } : {}) },
    ),
};

// Durable approval rules (permissions.rules.*): the remembered-decision store,
// listable and revocable. ws-only, so generic-invoke via invokeGatewayMethod.
export const permissionsClient = {
  rules: {
    list: () => invokeGatewayMethod('permissions.rules.list', {}),
    delete: (ruleId: string) => invokeGatewayMethod('permissions.rules.delete', { ruleId }),
  },
};
