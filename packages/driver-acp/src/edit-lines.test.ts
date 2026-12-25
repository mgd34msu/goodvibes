import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linesOfEdits } from './edit-lines.ts';

test('an edit is shown at its line also when the same text stands in the file more than once', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'edit-lines-'));
  try {
    const lines = (before: string, now: string, ...edits: ReadonlyArray<readonly [string, string]>) => {
      writeFileSync(join(cwd, 'a.txt'), now);
      return linesOfEdits(edits.map(([from, to]) => ({ path: 'a.txt', before: from, after: to })), cwd, undefined, () => before);
    };
    expect(lines('a\nx\nb\nx\n', 'a\nx\nb\ny\n', ['x', 'y'])).toEqual([[4]]);
    expect(lines('x\na\nx\n', 'yy\na\nyy\n', ['x', 'yy'])).toEqual([[1, 3]]);
    // The second edit moves the place of the first.
    expect(lines('a\nb\nc\n', 'a\nnew\nb\nC\n', ['c', 'C'], ['b', 'new\nb'])).toEqual([[4], [2]]);
    // Something else changed the file as well: rather no line than a wrong one.
    expect(lines('other\n', 'y\ny\n', ['x', 'y'])).toEqual([[]]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
