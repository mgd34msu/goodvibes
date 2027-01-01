/** The change an approval card asks about, in the words and rows that every client shows. */
import { parseDiffLines, type ApprovalChange, type ApprovalRecord, type DiffLine } from '@goodvibes/contracts';

export interface ChangeRow {
  readonly kind: DiffLine['kind'];
  readonly sign: '+' | '-' | ' ' | '';
  /** The line itself, the path above the lines of a file, or which line the next one is. */
  readonly text: string;
}

const SIGNS = { added: '+', removed: '-', context: ' ', hunk: '', file: '' } as const;

export function changeRows(text: string): readonly ChangeRow[] {
  const lines = parseDiffLines(text.split('\n'));
  return lines.map(({ kind, text: words }, at) => {
    const next = lines[at + 1];
    const number = next?.newLine ?? next?.oldLine;
    return { kind, sign: SIGNS[kind], text: kind !== 'hunk' ? words : number === undefined ? '…' : `Line ${number}` };
  });
}

/** How much is changed, and where when the card doesn't say that already. */
export function approvalChangeTitle({ change, summary }: Pick<ApprovalRecord, 'change' | 'summary'>): string | undefined {
  if (!change) return undefined;
  const { path, added, removed } = change;
  return `${path && !summary.includes(path) ? `Changes to ${path}` : 'Changes'}: +${added} −${removed}`;
}

/** What is said below the rows of a change that is too long for the card. */
export const approvalChangeRest = ({ leftOut }: ApprovalChange): string | undefined =>
  (leftOut ? `… and ${leftOut.toLocaleString('en-US')} more ${leftOut === 1 ? 'line' : 'lines'}` : undefined);
