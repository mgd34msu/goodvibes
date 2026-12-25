import { describe, expect, test } from 'bun:test';
import { readChangedFiles } from './git-changes.ts';

describe('changes window', () => {
  test('shows every line git gives, also those that look like git’s own', () => {
    const diff = [
      'diff --git a/src/plus.c b/src/plus.c',
      '--- a/src/plus.c',
      '+++ b/src/plus.c',
      '@@ -1,4 +1,3 @@',
      ' int i = 0;',
      '---j;',
      '--- a/old comment',
      '+++i;',
      ' diff --git a/x b/x',
      '@@ -9 +8,2 @@ int main() {',
      '-last',
      '\\ No newline at end of file',
      '+last\r',
      '++',
      'diff --git a/before.txt b/b/after.txt',
      'similarity index 100%',
      'rename from before.txt',
      'rename to b/after.txt',
      'diff --git "a/caf\\303\\251 1.txt" "b/caf\\303\\251 1.txt"',
      'new file mode 100644',
      'diff --git a/pic.png b/pic.png',
      'Binary files a/pic.png and b/pic.png differ',
      '',
    ].join('\n');
    const files = readChangedFiles(diff, [
      { path: 'src/plus.c', indexStatus: 'M', worktreeStatus: 'M' },
      { path: 'b/after.txt', oldPath: 'before.txt', indexStatus: 'R', worktreeStatus: ' ' },
      { path: 'café 1.txt', indexStatus: '?', worktreeStatus: '?' },
      { path: 'pic.png', indexStatus: ' ', worktreeStatus: 'M' },
      { path: 'gone again.txt', indexStatus: 'A', worktreeStatus: 'D' },
    ], 'head');

    expect(files.map((f) => [f.path, f.added, f.removed, f.what ?? '', f.noLines ?? ''])).toEqual([
      ['src/plus.c', 3, 3, '', ''],
      ['b/after.txt', 0, 0, 'renamed from before.txt', 'Its text did not change.'],
      ['café 1.txt', 0, 0, 'new', 'The file is empty.'],
      ['pic.png', 0, 0, 'binary', 'A binary file has no lines to show.'],
      ['gone again.txt', 0, 0, '', 'It is as in the last commit again, but a change to it is staged.'],
    ]);
    const [plus, renamed] = files;
    expect(plus!.hunks).toEqual(diff.split('\n').slice(3, 14));
    expect(plus!.partlyStaged).toBe(true);
    // Reverting the first part must not take more than that part along.
    expect(plus!.firstHunkPatch).toBe(`${diff.split('\n').slice(1, 9).join('\n')}\n`);
    expect(renamed!.toUnstage).toEqual(['b/after.txt', 'before.txt']);
  });
});
