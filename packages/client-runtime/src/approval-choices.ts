/** The answers an approval card offers, and the words every client says about them. */
import { ASSISTANT_CHAT_ID, type ApprovalDetailKind, type ApprovalRecord, type ApprovalScope } from '@goodvibes/contracts';

/** The cards that stand in a chat. Those of another machine stand in the assistant's, as the chats they come from aren't here. */
export const approvalsIn = (approvals: readonly ApprovalRecord[], openId: string): readonly ApprovalRecord[] =>
  approvals.filter(({ sessionId, elsewhere }) => sessionId === openId || (elsewhere !== undefined && openId === ASSISTANT_CHAT_ID));

/** What asks on another machine; undefined for a card of this one. */
export const askerElsewhere = ({ elsewhere }: Pick<ApprovalRecord, 'elsewhere'>): string | undefined =>
  elsewhere && (elsewhere.chat ? `"${elsewhere.chat}" on ${elsewhere.name}` : elsewhere.name);

/** What the card's detail is; a card GoodVibes judges names none and shows a command. */
export function approvalDetailLabel(kind: ApprovalDetailKind | undefined): string {
  if (kind === 'files') return 'Files';
  if (kind === 'input') return 'Input';
  if (kind === 'permissions') return 'Permissions';
  return 'Command';
}

/** What a card says before its detail. A command stands there in full, so of the summary only the rest is left. */
export function approvalSummary({ summary, detail, detailKind }: Pick<ApprovalRecord, 'summary' | 'detail' | 'detailKind'>): string {
  const command = detailKind === undefined ? detail?.replace(/\s+/g, ' ').trim() : undefined;
  const begin = command ? /^(?:Running|Starting background:) /.exec(summary)?.[0] : undefined;
  if (!command || !begin) return summary;
  const said = summary.slice(begin.length);
  let same = 0;
  while (same < command.length && said[same] === command[same]) same += 1;
  const isCut = same < command.length && said[same] === '…';
  if (same < command.length && !isCut) return summary;
  const rest = said.slice(same + (isCut ? 1 : 0)).trim().replace(/^\((.*)\)$/s, '$1');
  const deletes = rest.charAt(0).toUpperCase() + rest.slice(1);
  return [begin.startsWith('Starting') ? 'In the background' : '', deletes].filter(Boolean).join('. ');
}

/** Why it is asked, for an app that can't put a button beside it. */
export const approvalReasonText = ({ reason, needsDecisionModel }: Pick<ApprovalRecord, 'reason' | 'needsDecisionModel'>): string | undefined =>
  reason && `Reason: ${reason}${needsDecisionModel ? ' You can set one up in the settings, under Decision Model.' : ''}`;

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
