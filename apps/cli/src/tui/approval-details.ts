/** All that a question says, for the key `d`: the card itself has room for the beginning only. */
import {
  approvalChangeRest, approvalChangeTitle, approvalChoices, approvalDetailLabel, approvalKind, approvalNetworkText, approvalSummary, askerElsewhere, changeRows,
  deletedPaths, scopeText, type ChangeRow,
} from '@goodvibes/client-runtime';
import type { ApprovalRecord } from '@goodvibes/contracts';
import { formatQuestionLines } from '../plugin-ui-events.ts';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import { ansiWrap, type TuiThemePalette } from './themes.ts';

/** The keys that answer it, in words. */
export function approvalKeysText(approval: ApprovalRecord, isOfOther = false): string {
  const choices = approvalChoices(approval);
  const keys = [
    ...(choices.includes('once') ? ['y approves it once'] : []),
    ...(approval.networkIsolated ? ['o once with the network'] : []),
    ...(choices.includes('session') ? [`a ${scopeText('session', isOfOther)}`] : []),
    ...(choices.includes('workspace') ? [`w ${scopeText('workspace', isOfOther)}`] : []),
    ...(choices.includes('always') ? ['A always'] : []),
    'n denies it',
    ...(approval.takesWhy ? ['N denies it with a reason'] : []),
  ];
  return keys.join(', ');
}

/** A line of a change. A screen reader may leave out a sign, so it gets a word. */
export const changeRowText = ({ kind, sign, text }: ChangeRow, inWords = false): string => {
  const words = stripAllAnsi(text).trimEnd();
  if (!sign) return words;
  return inWords ? `${kind === 'added' ? 'Added: ' : kind === 'removed' ? 'Removed: ' : ''}${words}` : `${sign} ${words}`;
};

/** In the colours of a theme: what comes green and what goes red. */
export const changeRowInColour = (theme: TuiThemePalette, inWords = false) => (row: ChangeRow): string =>
  ansiWrap(row.kind === 'added' ? theme.success : row.kind === 'removed' ? theme.danger : theme.muted, changeRowText(row, inWords));

/** `askedIn`: the name of the chat it comes from, when that is another one. */
export function approvalDetailLines(approval: ApprovalRecord, paintRow: (row: ChangeRow) => string = changeRowText, askedIn?: string): string[] {
  const networkText = approvalNetworkText(approval);
  const asker = askedIn ?? askerElsewhere(approval);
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
  const { change } = approval;
  if (change) {
    const rest = approvalChangeRest(change);
    out.push('', sanitizeDisplayText(approvalChangeTitle(approval) ?? ''), ...changeRows(change.text).map((row) => `  ${paintRow(row)}`), ...(rest ? [`  ${rest}`] : []));
  }
  addText(`${approvalDetailLabel(approval.detailKind)}:`, approval.detail);
  addText('Folder:', approval.folder);
  addText('Reason:', approval.reason);
  addText('Longer answers cover:', approval.covers);
  return out;
}
