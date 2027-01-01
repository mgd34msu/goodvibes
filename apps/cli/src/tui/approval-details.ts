/** All that a question says, for the key `d`: the card itself has room for the beginning only. */
import { approvalChoices, approvalDetailLabel, approvalKind, approvalNetworkText, approvalSummary, askerElsewhere, deletedPaths } from '@goodvibes/client-runtime';
import type { ApprovalRecord } from '@goodvibes/contracts';
import { formatQuestionLines } from '../plugin-ui-events.ts';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';

/** The keys that answer it, in words. */
export function approvalKeysText(approval: ApprovalRecord): string {
  const choices = approvalChoices(approval);
  const keys = [
    ...(choices.includes('once') ? ['y approves it once'] : []),
    ...(choices.includes('session') ? ['a for this chat'] : []),
    ...(choices.includes('workspace') ? ['w for this project'] : []),
    ...(choices.includes('always') ? ['A always'] : []),
    'n denies it',
    ...(approval.takesWhy ? ['N denies it with a reason'] : []),
  ];
  return keys.join(', ');
}

export function approvalDetailLines(approval: ApprovalRecord): string[] {
  const networkText = approvalNetworkText(approval);
  const asker = askerElsewhere(approval);
  const out = [
    ...(approval.askedBy ? [`Asked by:    ${sanitizeDisplayText(approval.askedBy)}`] : []),
    ...(asker ? [`Asked in:    ${sanitizeDisplayText(asker)}`] : []),
    `Tool:        ${sanitizeDisplayText(approval.toolName)}`,
    `Kind:        ${sanitizeDisplayText(approvalKind(approval))}`,
    ...(networkText ? [`Network:     ${sanitizeDisplayText(networkText)}`] : []),
    `ID:          ${sanitizeDisplayText(approval.id)}`,
  ];
  const addSection = (heading: string, lines: readonly string[]): void => {
    out.push('', heading);
    for (const line of lines) {
      // Two paths can differ by a space alone, and a script can mean something else without its indentation.
      const safe = stripAllAnsi(line).trimEnd();
      out.push(safe ? `  ${safe}` : '');
    }
  };
  const addText = (heading: string, text: string | undefined): void => {
    if (text?.trim()) addSection(heading, text.split(/\r\n?|\n/));
  };
  const { questions } = approval;
  if (questions?.length) {
    addText('Questions:', questions.flatMap((_, i) => formatQuestionLines(approval, i)).join('\n'));
  } else {
    addText('Summary:', approvalSummary(approval));
  }
  const deleted = deletedPaths(approval);
  if (deleted) addSection(`${deleted.title}:`, deleted.lines);
  addText(`${approvalDetailLabel(approval.detailKind)}:`, approval.detail);
  addText('Folder:', approval.folder);
  addText('Reason:', approval.reason);
  addText('Longer answers cover:', approval.covers);
  return out;
}
