import { expect, test } from 'bun:test';
import { documentOfMarkdown, markupOfMarkdown } from './markdown.ts';

const TEXT = `## Steps

- Open **Settings**
  1. press \`{save}\`
- see [the log](https://ci.example.com/3)

\`\`\`ts
const all = { a: [1] };
\`\`\`

| Name | Value |
| --- | --- |
| a | 1 |`;

const text = (words: string, ...marks: object[]): object => ({ type: 'text', text: words, ...(marks.length > 0 ? { marks } : {}) });
const paragraph = (...content: object[]): object => ({ type: 'paragraph', content });
const row = (type: string, ...cells: string[]): object => ({ type: 'tableRow', content: cells.map((cell) => ({ type, content: [paragraph(text(cell))] })) });

test('Markdown keeps every word and its form, in the document for Atlassian and in the markup for a server of one\'s own', () => {
  expect(documentOfMarkdown(TEXT)).toEqual({
    type: 'doc',
    version: 1,
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [text('Steps')] },
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              paragraph(text('Open '), text('Settings', { type: 'strong' })),
              { type: 'orderedList', content: [{ type: 'listItem', content: [paragraph(text('press '), text('{save}', { type: 'code' }))] }] },
            ],
          },
          { type: 'listItem', content: [paragraph(text('see '), text('the log', { type: 'link', attrs: { href: 'https://ci.example.com/3' } }))] },
        ],
      },
      { type: 'codeBlock', attrs: { language: 'ts' }, content: [text('const all = { a: [1] };')] },
      { type: 'table', content: [row('tableHeader', 'Name', 'Value'), row('tableCell', 'a', '1')] },
    ],
  });
  expect(markupOfMarkdown(TEXT)).toBe(`h2. Steps

* Open *Settings*
*# press {{\\{save\\}}}
* see [the log|https://ci.example.com/3]

{code:javascript}
const all = { a: [1] };
{code}

||Name||Value||
|a|1|`);
});
