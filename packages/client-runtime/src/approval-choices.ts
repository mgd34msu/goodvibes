/** The answers an approval card offers, and the words every client says about them. */
import type { ApprovalDetailKind, ApprovalRecord, ApprovalScope } from '@goodvibes/contracts';

/** What the card's detail is; a card GoodVibes judges names none and shows a command. */
export function approvalDetailLabel(kind: ApprovalDetailKind | undefined): string {
  if (kind === 'files') return 'Files';
  if (kind === 'input') return 'Input';
  if (kind === 'permissions') return 'Permissions';
  return 'Command';
}

/** A card without the list comes from an older daemon; once always works there. */
export function approvalChoices(record: Pick<ApprovalRecord, 'scopes'>): readonly ApprovalScope[] {
  return record.scopes ?? ['once'];
}

/** What was applied, as `approval.resolve` reports it; an older daemon reports no scope. */
export function approvedText(scope: ApprovalScope | undefined): string {
  if (scope === 'once') return 'Approved once';
  if (scope === 'session') return 'Approved for this session';
  if (scope === 'workspace') return 'Approved for this workspace';
  if (scope === 'always') return 'Approved always';
  return 'Approved';
}

/** Why an answer the card does not offer did nothing. */
export function unofferedApprovalText(record: Pick<ApprovalRecord, 'scopes'>, scope: ApprovalScope): string {
  const offered = approvalChoices(record);
  if (offered.length === 1 && offered[0] === 'once') return 'Only once works for this request.';
  if (scope === 'once') return 'This agent offers only a lasting approval.';
  const lasting = scope === 'session' ? 'for this session' : scope === 'workspace' ? 'for this workspace' : 'always';
  return `Approving ${lasting} does not work for this request.`;
}
