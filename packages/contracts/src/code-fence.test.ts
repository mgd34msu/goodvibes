import { expect, test } from 'bun:test';
import { codeBlocks } from './code-fence.ts';

test('a block of code ends where it is ended, however it is written', () => {
  const found = (...lines: string[]) => codeBlocks(lines.join('\n')).map(({ lang, code, isWhole }) => [lang, code, isWhole]);

  // Three signs inside a block of four are part of its text, and so are signs of the other kind.
  expect(found('````md', '```ts', 'x', '```', '````', 'after')).toEqual([['md', '```ts\nx\n```', true]]);
  expect(found('~~~', '```', '~~~')).toEqual([['', '```', true]]);
  // Code within a line begins none.
  expect(found('```x``` is code', 'text')).toEqual([]);
  // Behind the number of a list, and moved to the right as far as it.
  expect(found('1. ```c++ main.cc', '   int a;', '     b;', '   ```', '2. next')).toEqual([['c++', 'int a;\n  b;', true]]);
  // A quote that is over ends what stood in it.
  expect(found('> ```', '> a', 'text', '```', 'b')).toEqual([['', 'a', true], ['', 'b', false]]);
});
