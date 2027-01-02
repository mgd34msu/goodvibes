/** A text in Markdown as Jira takes it: as a document at Atlassian, and in Jira's own markup on a server of one's own. */

interface Part {
  readonly kind: 'text' | 'break' | 'strong' | 'emphasis' | 'strikethrough' | 'codespan' | 'link'
    | 'paragraph' | 'heading' | 'blockquote' | 'code' | 'hr' | 'list' | 'listItem' | 'table' | 'tr' | 'th' | 'td';
  readonly parts: readonly Part[];
  readonly text?: string | undefined;
  /** Of a heading, from 1 to 6. */
  readonly level?: number | undefined;
  /** What a block of code is written in. */
  readonly language?: string | undefined;
  /** The number of the first item, for a list with numbers. */
  readonly start?: number | undefined;
  /** Where a link leads. */
  readonly address?: string | undefined;
}

const IN_A_LINE: ReadonlySet<Part['kind']> = new Set(['text', 'break', 'strong', 'emphasis', 'strikethrough', 'codespan', 'link']);
const BREAK: Part = { kind: 'break', parts: [] };
const textPart = (text: string): Part => ({ kind: 'text', text, parts: [] });
const wordsIn = (part: Part): string => part.text ?? part.parts.map(wordsIn).join('');

const broken = (text: string, sign: RegExp): readonly Part[] => text.split(sign).flatMap((line, at) => [...(at > 0 ? [BREAK] : []), ...(line ? [textPart(line)] : [])]);

/** What stands in a text as an address by itself has no `mailto:` or `http://`. */
const addressOf = (typed: string): string => (/^www\./i.test(typed) ? `http://${typed}` : /^[^\s:/@]+@[^\s:/@]+$/.test(typed) ? `mailto:${typed}` : typed);

function read(markdown: string): readonly Part[] {
  const known: Part[] = [];
  /** What is read already stands as its number between two signs that no text in Markdown has. Each other line break is one. */
  const partsAsWritten = (children: string): readonly Part[] => {
    const parts: Part[] = [];
    for (const [, number] of children.matchAll(/\0(\d+)\0|\n/g)) {
      const part = number === undefined ? BREAK : known[Number(number)];
      const last = parts.at(-1);
      if (part?.kind === 'text' && last?.kind === 'text') parts[parts.length - 1] = textPart(`${last.text}${part.text}`);
      else if (part) parts.push(part);
    }
    return parts;
  };
  /** With the line breaks that are written as a tag, as in a table, where there is no other way. */
  const partsIn = (children: string): readonly Part[] =>
    partsAsWritten(children).flatMap((part) => (part.kind === 'text' ? broken(part.text ?? '', /<br ?\/?>/i) : [part]));
  const put = (part: Part): string => `\0${known.push(part) - 1}\0`;
  const as = (kind: Part['kind']) => (children: string): string => put({ kind, parts: partsIn(children) });
  const all = Bun.markdown.render(markdown, {
    text: (text) => (text ? put(textPart(text)) : ''),
    strong: as('strong'),
    emphasis: as('emphasis'),
    strikethrough: as('strikethrough'),
    codespan: (children) => put({ kind: 'codespan', parts: partsAsWritten(children) }),
    link: (children, { href }) => put({ kind: 'link', address: addressOf(href), parts: partsIn(children) }),
    image: (children, { src }) => put({ kind: 'link', address: src, parts: children ? partsIn(children) : [textPart(src)] }),
    paragraph: as('paragraph'),
    heading: (children, { level }) => put({ kind: 'heading', level, parts: partsIn(children) }),
    blockquote: as('blockquote'),
    code: (children, meta) => put({ kind: 'code', language: meta?.language, parts: [textPart(partsAsWritten(children).map(wordsIn).join('').replace(/\n$/, ''))] }),
    hr: () => put({ kind: 'hr', parts: [] }),
    html: (children) => put({ kind: 'paragraph', parts: broken(partsAsWritten(children).map(wordsIn).join('').trimEnd(), /<br ?\/?>\n?|\n/i) }),
    list: (children, { start }) => put({ kind: 'list', start, parts: partsIn(children).filter(({ kind }) => kind === 'listItem') }),
    listItem: (children, { checked }) => {
      const parts = partsIn(children);
      if (checked === undefined) return put({ kind: 'listItem', parts });
      const box = textPart(checked ? '[x] ' : '[ ] ');
      const [first, ...rest] = parts;
      return put({ kind: 'listItem', parts: first?.kind === 'paragraph' ? [{ ...first, parts: [box, ...first.parts] }, ...rest] : [box, ...parts] });
    },
    table: as('table'),
    tr: as('tr'),
    th: as('th'),
    td: as('td'),
  }, { autolinks: true });
  return partsIn(all);
}

/** What stands in no paragraph, as in an item with a single line, gets one. */
function inParagraphs(parts: readonly Part[]): readonly Part[] {
  const blocks: Part[] = [];
  let line: Part[] = [];
  const end = (): void => {
    if (line.some(({ kind }) => kind !== 'break')) blocks.push({ kind: 'paragraph', parts: line });
    line = [];
  };
  for (const part of parts) {
    if (IN_A_LINE.has(part.kind)) {
      line.push(part);
      continue;
    }
    end();
    blocks.push(part);
  }
  end();
  return blocks;
}

/** In a quote or an item of a list, Jira takes only paragraphs, lists and code. */
const plainBlocks = (parts: readonly Part[]): readonly Part[] => inParagraphs(parts).flatMap((part): readonly Part[] => {
  switch (part.kind) {
    case 'heading': return [{ kind: 'paragraph', parts: [{ kind: 'strong', parts: part.parts }] }];
    case 'blockquote': return plainBlocks(part.parts);
    case 'table': return part.parts.map((row) => ({ kind: 'paragraph', parts: row.parts.flatMap((cell, at) => [...(at > 0 ? [textPart(' | ')] : []), ...cell.parts]) }));
    case 'hr': return [];
    default: return [part];
  }
});

/** Jira knows no addresses that count from where the text is. */
const isWhole = (address: string): boolean => /^(?:https?|ftps?|mailto|tel):/i.test(address);

type DocumentNode = Readonly<Record<string, unknown>> & { readonly type: string };

const holding = (type: string, content: readonly DocumentNode[], attrs?: Readonly<Record<string, unknown>>): DocumentNode => ({
  type, ...(attrs ? { attrs } : {}), ...(content.length > 0 ? { content } : {}),
});

function lineInDocument(parts: readonly Part[], marks: readonly DocumentNode[] = []): readonly DocumentNode[] {
  const marked = (mark: DocumentNode): readonly DocumentNode[] => [...marks.filter(({ type }) => type !== mark.type), mark];
  const text = (words: string): DocumentNode => ({ type: 'text', text: words, ...(marks.length > 0 ? { marks } : {}) });
  return parts.flatMap((part): readonly DocumentNode[] => {
    switch (part.kind) {
      case 'text': return part.text ? [text(part.text)] : [];
      case 'break': return [{ type: 'hardBreak' }];
      case 'strong': return lineInDocument(part.parts, marked({ type: 'strong' }));
      case 'emphasis': return lineInDocument(part.parts, marked({ type: 'em' }));
      case 'strikethrough': return lineInDocument(part.parts, marked({ type: 'strike' }));
      // Code can be a link, and nothing else besides.
      case 'codespan': return lineInDocument(part.parts, [...marks.filter(({ type }) => type === 'link'), { type: 'code' }]);
      case 'link': {
        const { address } = part;
        // A picture in a link leads where that leads.
        if (!address || marks.some(({ type }) => type === 'link')) return lineInDocument(part.parts, marks);
        return isWhole(address)
          ? lineInDocument(part.parts, marked({ type: 'link', attrs: { href: address } }))
          : [...lineInDocument(part.parts, marks), text(` (${address})`)];
      }
      default: return lineInDocument(part.parts, marks);
    }
  });
}

const blocksInDocument = (parts: readonly Part[]): readonly DocumentNode[] => inParagraphs(parts).map((part): DocumentNode => {
  switch (part.kind) {
    case 'heading': return holding('heading', lineInDocument(part.parts), { level: part.level });
    case 'blockquote': {
      const content = blocksInDocument(plainBlocks(part.parts));
      return holding('blockquote', content.length > 0 ? content : [{ type: 'paragraph' }]);
    }
    case 'code': return holding('codeBlock', lineInDocument(part.parts), part.language ? { language: part.language } : undefined);
    case 'hr': return { type: 'rule' };
    case 'list': return holding(part.start === undefined ? 'bulletList' : 'orderedList', part.parts.map((item) => {
      const content = blocksInDocument(plainBlocks(item.parts));
      const first = content[0]?.type;
      return holding('listItem', first === 'paragraph' || first === 'codeBlock' ? content : [{ type: 'paragraph' }, ...content]);
    }), part.start === undefined || part.start === 1 ? undefined : { order: part.start });
    case 'table': return holding('table', part.parts.map((row) => holding('tableRow', row.parts.map((cell) => (
      holding(cell.kind === 'th' ? 'tableHeader' : 'tableCell', [holding('paragraph', lineInDocument(cell.parts))]))))));
    default: return holding('paragraph', lineInDocument(part.parts));
  }
});

/** As the Jira at Atlassian takes it. */
export function documentOfMarkdown(markdown: string): DocumentNode {
  const content = blocksInDocument(read(markdown));
  return { type: 'doc', version: 1, content: content.length > 0 ? content : [{ type: 'paragraph' }] };
}

/** The names Jira has for what code can be written in. Another one it answers with an error in the text. */
const CODE_LANGUAGES: ReadonlyMap<string, string> = new Map([
  ...['actionscript', 'ada', 'applescript', 'bash', 'c', 'c#', 'c++', 'css', 'erlang', 'go', 'groovy', 'haskell', 'html', 'java', 'javascript', 'json', 'lua', 'objc', 'perl',
    'php', 'python', 'r', 'ruby', 'scala', 'sql', 'swift', 'visualbasic', 'xml', 'yaml'].map((name) => [name, name] as const),
  ...Object.entries({
    js: 'javascript', jsx: 'javascript', mjs: 'javascript', ts: 'javascript', tsx: 'javascript', typescript: 'javascript', jsonc: 'json', json5: 'json', sh: 'bash', shell: 'bash', zsh: 'bash',
    py: 'python', rb: 'ruby', cs: 'c#', csharp: 'c#', cpp: 'c++', golang: 'go', yml: 'yaml', svg: 'xml', vb: 'visualbasic', 'objective-c': 'objc', pl: 'perl', hs: 'haskell',
  }),
]);

const isOfWord = (sign: string | undefined): boolean => sign !== undefined && /[\p{L}\p{N}]/u.test(sign);

/** Signs that would mean something in the markup of Jira stand for themselves. */
const escaped = (text: string): string => text
  .replace(/\\(?![\p{L}\p{N}])/gu, '&#92;')
  .replace(/[{}[\]|^~]/g, '\\$&')
  .replace(/(?<![\p{L}\p{N}])[*_+-](?=\S)|(?<=\S)[*_+-](?![\p{L}\p{N}])/gu, '\\$&')
  .replace(/!(?=\S)|\?(?=\?)|\((?=(?:[xyni?!/]|on|off)\))/gi, '\\$&');

/** What begins a line must not look like an item of a list or a heading. */
const begun = (line: string): string => line.replace(/^(?=[#*-]+\s)/, '\\').replace(/^(h[1-6]|bq)\.(?=\s)/, '$1&#46;');

const SIGNS: Readonly<Partial<Record<Part['kind'], string>>> = { strong: '*', emphasis: '_', strikethrough: '-' };

function lineInMarkup(parts: readonly Part[], isInLink = false): string {
  let line = '';
  for (const [at, part] of parts.entries()) {
    const sign = SIGNS[part.kind];
    if (part.kind === 'break') line += '\n';
    else if (part.kind === 'text') line += escaped(part.text ?? '');
    else if (part.kind === 'codespan') line += `{{${escaped(wordsIn(part))}}}`;
    else if (part.kind === 'link') {
      const { address } = part;
      const label = lineInMarkup(part.parts, true);
      const target = address?.replace(/[\s|[\]{}]/g, (one) => encodeURIComponent(one));
      if (!address || isInLink) line += label;
      else line += !isWhole(address) ? `${label} (${escaped(address)})` : wordsIn(part) === address ? `[${target}]` : `[${label.replaceAll('\n', ' ')}|${target}]`;
    } else if (sign) {
      const next = parts[at + 1];
      // Within a word, such a sign only counts in braces.
      const mark = isOfWord(line.at(-1)) || isOfWord(next && wordsIn(next)[0]) ? `{${sign}}` : sign;
      line += lineInMarkup(part.parts, isInLink).split('\n').map((words) => (words.trim() ? `${mark}${words}${mark}` : words)).join('\n');
    }
  }
  return line;
}

const linesInMarkup = (parts: readonly Part[]): string => lineInMarkup(parts).split('\n').map(begun).join('\n');

function codeInMarkup({ language, parts }: Part): string {
  const code = parts.map(wordsIn).join('');
  const known = CODE_LANGUAGES.get(language?.toLowerCase() ?? '');
  const tag = code.includes('{noformat}') || (known && !code.includes('{code}')) ? 'code' : 'noformat';
  return `{${tag}${tag === 'code' && known ? `:${known}` : ''}}\n${code}\n{${tag}}`;
}

/** `before` are the signs of the lists around it. */
function listInMarkup({ start, parts }: Part, before: string): string {
  // Jira counts from 1. Numbers that begin later, as after a block of code, are written out.
  const counts = start !== undefined && start !== 1 && before === '' ? start : undefined;
  const sign = counts === undefined ? `${before}${start === undefined ? '*' : '#'}` : '';
  return parts.map((item, at) => {
    const blocks = plainBlocks(item.parts).map((part, number) => (
      part.kind === 'list' ? `${number === 0 ? '\n' : ''}${listInMarkup(part, sign)}` : part.kind === 'code' ? codeInMarkup(part) : linesInMarkup(part.parts)));
    return `${sign || `${(counts ?? 1) + at}.`} ${blocks.join('\n')}`;
  }).join('\n');
}

const blocksInMarkup = (parts: readonly Part[]): string => inParagraphs(parts).map((part) => {
  switch (part.kind) {
    case 'heading': return `h${part.level}. ${lineInMarkup(part.parts).replaceAll('\n', ' ')}`;
    case 'blockquote': return `{quote}\n${blocksInMarkup(plainBlocks(part.parts))}\n{quote}`;
    case 'code': return codeInMarkup(part);
    case 'hr': return '----';
    case 'list': return listInMarkup(part, '');
    case 'table': return part.parts.map(({ parts: cells }) => {
      const border = cells[0]?.kind === 'th' ? '||' : '|';
      return `${border}${cells.map((cell) => lineInMarkup(cell.parts).replaceAll('\n', ' \\\\ ') || ' ').join(border)}${border}`;
    }).join('\n');
    default: return linesInMarkup(part.parts);
  }
}).join('\n\n');

/** As a Jira on a server of one's own takes it. */
export const markupOfMarkdown = (markdown: string): string => blocksInMarkup(read(markdown));
