/** The answers an approval card offers, and the words every client says about them. */
import type { ApprovalDetailKind, ApprovalRecord, ApprovalScope } from '@goodvibes/contracts';

/** What the card's detail is; a card GoodVibes judges names none and shows a command. */
export function approvalDetailLabel(kind: ApprovalDetailKind | undefined): string {
  if (kind === 'files') return 'Files';
  if (kind === 'input') return 'Input';
  if (kind === 'permissions') return 'Permissions';
  return 'Command';
}

/** Whether the command will have the network. Nothing for a card where that is no question. */
export function approvalNetworkText(
  record: Pick<ApprovalRecord, 'networkIsolated' | 'networkIsolationUnavailable' | 'detectedDestinations'>,
): string | undefined {
  const text = record.networkIsolated
    ? 'This command runs without the network.'
    : record.networkIsolationUnavailable
      ? "GoodVibes can't keep this command off the network."
      : undefined;
  return text && record.detectedDestinations?.length ? `${text} It names ${record.detectedDestinations.join(', ')}.` : text;
}

/** Every path that is deleted, one to a line, and what stands above them. Nothing when the summary names them all. */
export function deletedPaths(record: Pick<ApprovalRecord, 'deletes'>): { readonly title: string; readonly lines: readonly string[] } | undefined {
  if (!record.deletes?.length) return undefined;
  return {
    title: `All ${record.deletes.length} paths it deletes`,
    // The name of a file can hold a line break, which must not make two paths of one.
    lines: record.deletes.map((path) => path.replace(/[\r\n]/g, (mark) => (mark === '\n' ? '\\n' : '\\r'))),
  };
}

/** A card without the list comes from an older daemon; once always works there. */
export function approvalChoices(record: Pick<ApprovalRecord, 'scopes'>): readonly ApprovalScope[] {
  return record.scopes ?? ['once'];
}

const KIND_WORDS: Readonly<Partial<Record<string, string>>> = {
  read: 'reading',
  write: 'change',
  exec: 'command',
  admin: 'settings',
};

/** What kind of thing is asked about. */
export const approvalKind = (record: Pick<ApprovalRecord, 'riskClass'>): string => KIND_WORDS[record.riskClass] ?? record.riskClass;

/** What was applied, as `approval.resolve` reports it; an older daemon reports no scope. */
export function approvedText(scope: ApprovalScope | undefined): string {
  return scope ? `Approved ${scopeText(scope)}` : 'Approved';
}

/** How long an answer holds. */
export const scopeText = (scope: ApprovalScope): string =>
  (scope === 'session' ? 'for this chat' : scope === 'workspace' ? 'for this project' : scope);

/** Why an answer the card does not offer did nothing. */
export function unofferedApprovalText(record: Pick<ApprovalRecord, 'scopes'>, scope: ApprovalScope): string {
  const offered = approvalChoices(record);
  if (offered.length === 1 && offered[0] === 'once') return 'Only once works for this request.';
  if (scope === 'once') return 'This agent offers only a lasting approval.';
  return `Approving ${scopeText(scope)} does not work for this request.`;
}
