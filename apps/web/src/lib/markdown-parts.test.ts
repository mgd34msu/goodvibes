import { expect, test } from 'bun:test';
import { markdownParts, type MarkdownParts } from './markdown-parts.ts';

/** `count` pieces, each with a word that no other text here has. */
const pieces = (name: string, count: number, piece: (word: string, i: number) => string, between = '\n'): string =>
  Array.from({ length: count }, (_, i) => piece(`${name}${i}x`, i)).join(between);

const TEXTS = [
  pieces('paragraph', 400, (word) => `${word} says something with **bold** words, and goes on in a second sentence.`, '\n\n'),
  pieces('entry', 400, (word, i) => `${i + 1}. ${word} with more below it\n   - below ${word}\n\n   A paragraph of ${word}.`),
  `| Name | Size |\n| --- | --- |\n${pieces('row', 600, (word) => `| ${word} | 12 |`)}`,
  `\`\`\`ts\n${pieces('code', 600, (word) => `const ${word} = 1;`)}\n\`\`\``,
  `- An entry with code:\n\n  \`\`\`ts\n${pieces('inner', 900, (word) => `  const ${word} = 1;`)}\n  \`\`\`\n`,
  pieces('moved', 900, (word) => `    const ${word} = 1;`),
  `    ${pieces('oneline', 1_500, (word) => word, ';')}`,
  `Behind it.\n\n${pieces('log', 900, (word) => `12:00 ${word} was done`)}`,
  pieces('json', 1_500, (word) => `{"id":"${word}"}`, ','),
  pieces('words', 3_000, (word) => word, ' '),
  `See [the page][p] and the note[^n].\n\n[p]: https://example.com/definitionx\n[^n]: noted0x\n\n    noted1x`,
  `\`\`\`\n${pieces('open', 900, (word) => `${word} in code that never ends`)}`,
];

const wordsOf = (text: string): readonly string[] => [...new Set(text.match(/[a-z]+\d+x/g) ?? [])];

test('the parts of a very long message hold every word of it, in order, also while it is written', () => {
  const content = TEXTS.join('\n\n# Next\n\n');
  let written: MarkdownParts | undefined;
  for (let end = 3_000; end < content.length; end += 3_000) written = markdownParts(content.slice(0, end), written);
  for (const { parts } of [markdownParts(content), markdownParts(content, written)]) {
    expect(parts.length).toBeGreaterThan(20);
    expect(wordsOf(parts.map(({ text }) => text).join('\n'))).toEqual(wordsOf(content));
    // The page keeps them apart by where they begin.
    expect(new Set(parts.map(({ at }) => at)).size).toBe(parts.length);
  }
});
