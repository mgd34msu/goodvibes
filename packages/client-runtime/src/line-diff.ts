import { compareLines } from '@goodvibes/contracts/compare-lines';

export interface LineDiffRow {
  readonly kind: 'same' | 'add' | 'del';
  readonly text: string;
}

export interface LineDiffResult {
  readonly rows: readonly LineDiffRow[];
  readonly additions: number;
  readonly deletions: number;
}

const linesOf = (text: string): string[] => (text === '' ? [] : text.replace(/\r\n/g, '\n').split('\n'));

/** Two texts line by line: what both have, and what is only in the left one or only in the right one. */
export function computeLineDiff(leftText: string, rightText: string): LineDiffResult {
  const left = linesOf(leftText);
  const right = linesOf(rightText);
  let [atLeft, atRight, additions, deletions] = [0, 0, 0, 0];
  const rows = compareLines(left, right).map((step): LineDiffRow => {
    if (step === 'added') {
      additions += 1;
      return { kind: 'add', text: right[atRight++]! };
    }
    if (step === 'removed') deletions += 1;
    else atRight += 1;
    return { kind: step === 'removed' ? 'del' : 'same', text: left[atLeft++]! };
  });
  return { rows, additions, deletions };
}
