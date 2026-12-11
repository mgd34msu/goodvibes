import { describe, expect, test } from 'bun:test';
import { parseUnifiedDiff } from './diff-parser.ts';

describe('unified diff multibuffer parser', () => {
  test('parses multi-file unified diffs with accurate addition and deletion counts', () => {
    const sample = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 111..222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,3 @@',
      ' const x = 1;',
      '-const y = 2;',
      '+const y = 3;',
      '+const z = 4;',
      'diff --git a/README.md b/README.md',
      '--- a/README.md',
      '+++ b/README.md',
      '@@ -1 +1 @@',
      '-old',
      '+new',
    ].join('\n');

    const files = parseUnifiedDiff(sample);
    expect(files).toHaveLength(2);
    expect(files[0]!.path).toBe('src/a.ts');
    expect(files[0]!.additions).toBe(2);
    expect(files[0]!.deletions).toBe(1);
    expect(files[1]!.path).toBe('README.md');
    expect(files[1]!.additions).toBe(1);
    expect(files[1]!.deletions).toBe(1);

    const deletedDiff = [
      'diff --git a/old.ts b/old.ts',
      'deleted file mode 100644',
      '--- a/old.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-export const old = 1;',
    ].join('\n');
    const delFiles = parseUnifiedDiff(deletedDiff);
    expect(delFiles).toHaveLength(1);
    expect(delFiles[0]!.additions).toBe(0);
    expect(delFiles[0]!.deletions).toBe(1);
  });
});
