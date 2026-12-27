import { wrapLines } from './surface-kit.ts';
import { getDisplayWidth, wrapAnsiLineDetailed } from './width.ts';

/** What the kinds of diagrams have in common: their texts, and rows no wider than there is room. */

const ENTITIES: Readonly<Record<string, string>> = {
  quot: '"', apos: "'", amp: '&', lt: '<', gt: '>', nbsp: ' ', num: '#', semi: ';', colon: ':', lpar: '(', rpar: ')', copy: '©', hellip: '…',
};

const LOOKS_RE = /<\/?(?:b|i|u|em|strong|small|sub|sup|code|span|center|font|p|div)(?:\s[^<>]*)?>/gi;

/** A text of a diagram as it is read: without its quotes, and what HTML and Markdown say about its looks left out. */
export function labelText(raw: string): string {
  let text = raw.trim();
  const quote = text[0];
  if (text.length > 1 && (quote === '"' || quote === "'") && text.endsWith(quote)) text = text.slice(1, -1).trim();
  if (text.length > 1 && text.startsWith('`') && text.endsWith('`')) text = text.slice(1, -1).replace(/\*\*|__/g, '');
  return text
    .replace(/<br\s*\/?>|\\n/gi, '\n')
    .replace(LOOKS_RE, '')
    .replace(/\bfa[a-z]?:fa-[\w-]+ ?/g, '')
    .replace(/[#&](?:#?(\d{1,7})|([a-z]+));/gi, (whole: string, code: string | undefined, name: string | undefined) => {
      if (name !== undefined) return ENTITIES[name.toLowerCase()] ?? whole;
      const point = Number(code);
      return point >= 0xa0 && point <= 0x10ffff || point >= 0x20 && point < 0x7f ? String.fromCodePoint(point) : whole;
    })
    .split('\n').map((line) => line.trim()).join('\n')
    .trim();
}

export const inOneLine = (text: string): string => text.replaceAll('\n', ' ');

export const linked = (text: string, url: string | undefined): string => (url ? `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\` : text);

/** A row that goes on in the next ones, `hang` further to the right, where it is too wide. */
export const wrapped = (text: string, width: number, hang = 0): string[] =>
  wrapAnsiLineDetailed(text, width, hang).map((row, at) => (at === 0 ? row.text : `${' '.repeat(hang)}${row.text}`));

export function box(label: string, width: number, url?: string): string[] {
  const lines = wrapLines(label, Math.max(4, width - 4));
  const wide = Math.max(4, ...lines.map((line) => getDisplayWidth(line)));
  return [
    `┌${'─'.repeat(wide + 2)}┐`,
    ...lines.map((line) => `│ ${line}${' '.repeat(wide - getDisplayWidth(line))} │`),
    `└${'─'.repeat(wide + 2)}┘`,
  ].map((row) => linked(row, url));
}

/** What belongs together, with its name above it. */
export const framed = (title: string, rows: readonly string[], width: number): string[] => [
  ...wrapped(`┌╌ ${inOneLine(title)}`.trimEnd(), width, 3),
  ...rows.map((row) => `╎ ${row}`),
  '└╌',
];
