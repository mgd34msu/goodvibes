/**
 * What is said when a message is read aloud: its words, without the signs of Markdown. A link is said by its text, a
 * block of code is left out. Used by the web app for the voice of the browser and by mod-voice for every speech service.
 */

const PUNCTUATION_RE = /[\p{P}\p{S}]/u;
const FENCE_RE = /^[ \t]*(?:```|~~~)/;
const RULE_RE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|=+[ \t]*)$/;
const QUOTE_RE = /^(?:[ \t]{0,3}>[ \t]?)+/;
const LIST_ITEM_RE = /^[ \t]*(?:[-*+][ \t]+|(\d{1,9}[.)][ \t]+))(?:\[[ xX]\][ \t]+)?/;
const HEADING_RE = /^[ \t]{0,3}#{1,6}(?:[ \t]+|$)/;
const TABLE_RULE_RE = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const REFERENCE_RE = /^ {0,3}\[(?!\^)([^[\]]+)\]:[ \t]*\S+(?:[ \t]+["'(].*["')])?[ \t]*$/;
const TAG_RE = /<!--(?:(?!<!--)[\s\S])*?-->|<\/?(?:a|abbr|b|blockquote|br|code|del|details|div|em|h[1-6]|hr|i|img|ins|kbd|li|mark|ol|p|pre|s|samp|small|span|strong|sub|summary|sup|table|tbody|td|th|thead|tr|u|ul|var)(?:\s[^<>]*)?\/?>/gi;
/** The address of a link: parentheses in it come in pairs. */
const ADDRESS_SRC = '\\((?:[^()]|\\([^()]*\\))*\\)';
const IMAGE_RE = new RegExp(`!\\[([^[\\]]*)\\]${ADDRESS_SRC}`, 'g');
const LINK_RE = new RegExp(`\\[((?:[^[\\]]|\\[[^[\\]]*\\])*)\\]${ADDRESS_SRC}`, 'g');
const WEB_ADDRESS_RE = /<?https?:\/\/[^\s<>]*[^\s<>.,;:!?'")\]*_~]>?/gi;
const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', '#39': '\'', nbsp: ' ' };

/** Leaves out code and keys. A block without an end reaches to the end of the text. */
function withoutCodeBlocks(text: string): string {
  let isCode = false;
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    if (FENCE_RE.test(line)) {
      isCode = !isCode;
      if (isCode) lines.push('(code omitted)');
    } else if (!isCode) {
      lines.push(line);
    }
  }
  return lines.join('\n').replace(/-----BEGIN [^\n-]+-----[\s\S]*?(?:-----END [^\n-]+-----|$)/g, '(key omitted)');
}

/** Puts what stands in backticks, and a sign after a backslash, aside: there a sign is only a sign. */
function setLiteralsAside(text: string, setAside: (literal: string) => string): string {
  const lastOfLength = new Map<number, number>();
  for (const run of text.matchAll(/`+/g)) lastOfLength.set(run[0].length, run.index);
  const signs = /\\[\n!-/:-@[-`{-~]|`+/g;
  let out = '';
  let at = 0;
  for (let sign = signs.exec(text); sign !== null; sign = signs.exec(text)) {
    out += text.slice(at, sign.index);
    at = signs.lastIndex;
    if (sign[0].startsWith('\\')) {
      out += setAside(sign[0].slice(1));
      continue;
    }
    if (lastOfLength.get(sign[0].length)! <= sign.index) continue;
    const ends = /`+/g;
    ends.lastIndex = at;
    let end = ends.exec(text)!;
    while (end[0].length !== sign[0].length) end = ends.exec(text)!;
    out += setAside(text.slice(at, end.index).trim());
    at = ends.lastIndex;
    signs.lastIndex = at;
  }
  return out + text.slice(at);
}

/** Takes out the signs for bold, italic and struck through. "2 * 3" and "snake_case" stay as they are. */
function withoutEmphasis(text: string): string {
  const runs = [...text.matchAll(/\*+|_+|~~/g)];
  if (runs.length === 0) return text;
  const isRemoved = new Set<number>();
  const open: { readonly at: number; readonly sign: string }[] = [];
  for (const [at, run] of runs.entries()) {
    const sign = run[0];
    const before = text[run.index - 1] ?? ' ';
    const after = text[run.index + sign.length] ?? ' ';
    const isSpaceBefore = /\s/.test(before);
    const isSpaceAfter = /\s/.test(after);
    const isWordBefore = !isSpaceBefore && !PUNCTUATION_RE.test(before);
    const isWordAfter = !isSpaceAfter && !PUNCTUATION_RE.test(after);
    const isLeft = !isSpaceAfter && (isWordAfter || !isWordBefore);
    const isRight = !isSpaceBefore && (isWordBefore || !isWordAfter);
    const isInWord = isWordBefore && isWordAfter;
    if (isInWord && sign.startsWith('_')) continue;
    if (isRight) {
      const start = open.findLastIndex((run) => run.sign === sign);
      if (start !== -1) {
        isRemoved.add(open[start]!.at).add(at);
        open.length = start;
        continue;
      }
    }
    // One part of a longer message can hold the start of bold text without its end.
    if (sign.length > 1 && !isInWord && (isLeft || isRight)) isRemoved.add(at);
    if (isLeft) open.push({ at, sign });
  }
  let out = '';
  let from = 0;
  for (const [at, run] of runs.entries()) {
    if (!isRemoved.has(at)) continue;
    out += text.slice(from, run.index);
    from = run.index + run[0].length;
  }
  return out + text.slice(from);
}

function wordsOf(text: string, references: ReadonlySet<string>): string {
  const literals: string[] = [];
  let words = setLiteralsAside(text, (literal) => `\uE000${literals.push(literal) - 1}\uE001`)
    .replace(TAG_RE, ' ')
    .replace(IMAGE_RE, '$1')
    .replace(LINK_RE, (_link, label: string) => label.trim() || 'a link')
    .replace(/\[\^[^[\]\s]+\]:?/g, '');
  if (references.size > 0) {
    words = words.replace(/!?\[([^[\]]+)\](?:\[([^[\]]*)\])?/g, (whole, label: string, name: string | undefined) =>
      references.has((name || label).toLowerCase()) ? label : whole);
  }
  words = withoutEmphasis(words.replace(WEB_ADDRESS_RE, 'a link'))
    .replace(/&(amp|lt|gt|quot|apos|#39|nbsp);/g, (_entity, name: string) => ENTITIES[name]!);
  return words.replace(/\uE000(\d+)\uE001/g, (_mark, at: string) => literals[Number(at)] ?? '');
}

/** The cells of a row, said one after the other. */
function rowOf(line: string): string {
  const cells = line.split(/(?<!\\)\|/).map((cell) => cell.trim()).filter(Boolean).join(', ');
  return cells && !/[.!?:]$/.test(cells) ? `${cells}.` : cells;
}

/** The words of a message, in the lines it has. */
export function spokenText(markdown: string): string {
  const references = new Set<string>();
  const lines: string[] = [];
  for (const line of withoutCodeBlocks(markdown.replace(/\r\n?/g, '\n').replace(/[\uE000\uE001]/g, '')).split('\n')) {
    const reference = REFERENCE_RE.exec(line);
    if (reference) references.add(reference[1]!.toLowerCase());
    else lines.push(line);
  }

  const blocks: string[] = [];
  let block: string[] = [];
  const endBlock = (): void => {
    if (block.length > 0) blocks.push(wordsOf(block.join('\n'), references));
    block = [];
  };
  let isTable = false;
  for (const [at, whole] of lines.entries()) {
    const line = whole.replace(QUOTE_RE, '');
    const isRow = line.includes('|');
    if (isRow && !isTable && TABLE_RULE_RE.test(lines[at + 1]?.replace(QUOTE_RE, '') ?? '') && lines[at + 1]!.includes('|')) {
      endBlock();
      isTable = true;
    } else if (!isRow) {
      isTable = false;
    }
    if (isTable) {
      if (!TABLE_RULE_RE.test(line)) blocks.push(wordsOf(rowOf(line), references));
      continue;
    }
    if (!line.trim() || RULE_RE.test(line)) {
      endBlock();
      blocks.push('');
      continue;
    }
    const item = LIST_ITEM_RE.exec(line);
    const content = item ? `${item[1] ?? ''}${line.slice(item[0].length)}` : line;
    const isHeading = HEADING_RE.test(content);
    if (item || isHeading) endBlock();
    block.push(isHeading ? content.replace(HEADING_RE, '').replace(/[ \t]+#+[ \t]*$/, '') : content);
    if (isHeading) endBlock();
  }
  endBlock();
  return blocks.join('\n');
}
