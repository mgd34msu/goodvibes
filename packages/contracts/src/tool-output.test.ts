import { expect, test } from 'bun:test';
import { describeToolOutput, diffOutput, diffText, parseDiffLines } from './index.ts';

test('A diff keeps the file\'s own line numbers and gives back both sides, even where the code looks like diff marks', () => {
  const file = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  const before = [...file.slice(0, 10), '-- a comment', '++ counter', ...file.slice(10)];
  const after = [...file.slice(0, 10), '++ counter', 'new', ...file.slice(10, 30), ...file.slice(32)];
  const lines = parseDiffLines(diffText(before.join('\n'), after.join('\n'), 101).split('\n'));

  for (const line of lines) {
    if (line.oldLine !== undefined) expect(before[line.oldLine - 101]).toBe(line.text);
    if (line.newLine !== undefined) expect(after[line.newLine - 101]).toBe(line.text);
  }
  expect(lines.filter((l) => l.kind === 'removed').map((l) => l.text)).toEqual(['-- a comment', 'line 31', 'line 32']);
  expect(lines.filter((l) => l.kind === 'added').map((l) => l.text)).toEqual(['new']);
  expect(lines.filter((l) => l.kind === 'hunk')).toHaveLength(2);

  // A change to nothing but what is masked still shows, without it
  const masked = diffText('a\nkey=one\nb', 'a\nkey=two\nb', 1, (text) => text.replace(/key=.*/, 'key=…'));
  expect(masked.split('\n').slice(1)).toEqual([' a', '-key=…', '+key=…', ' b']);

  const several = diffOutput([
    { path: 'a.ts', hunks: `--- a/a.ts\n+++ b/a.ts\n${diffText('one', 'two')}` },
    { path: 'b.ts', hunks: diffText('', 'three') },
  ])!;
  expect(parseDiffLines(several.text.split('\n')).filter((l) => l.kind === 'file').map((l) => l.text)).toEqual(['a.ts', 'b.ts']);
  expect(describeToolOutput(several)).toMatchObject({ kind: 'diff', added: 2, removed: 1 });
});
