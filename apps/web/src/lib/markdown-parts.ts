/**
 * A very long text in Markdown in parts, each of which is read and drawn by itself. As one text it takes the browser
 * seconds to minutes: the time for a paragraph grows with the square of its length.
 */
import { cutAt } from '@goodvibes/contracts';
import { codeFence, codeOf, endsCode, type CodeFence } from '@goodvibes/contracts/code-fence';

/** Up to this length a text is one part, unless a paragraph or a block of code in it is longer than `LARGEST_PART`. */
const WHOLE_UP_TO = 30_000;
/** From this length on a part ends where the next heading, paragraph or block begins. */
const PART_CHARS = 5_000;
/** Without one, it ends between two entries, rows or lines before it gets this long. */
const LARGEST_PART = 10_000;
/** What stands in one entry of a list is only parted from this length on, as the rest of it isn't shown as deep. */
const LARGEST_ENTRY = 30_000;

export interface MarkdownPart {
  /** Where it begins in the whole text. No other part of the text has the same. */
  readonly at: number;
  readonly text: string;
  /** For a long block of code its language, which can be empty. `text` is then the code. */
  readonly language?: string;
  /** What the list counts on from with which the part begins. The number in the text can be the same for every entry. */
  readonly firstNumber?: number;
  /** The paragraph, list or table goes on in the next part. */
  readonly goesOn: boolean;
}

/** Where a link or a footnote leads that is only named in the text. */
interface Definition {
  readonly at: number;
  readonly text: string;
}
type Definitions = ReadonlyMap<string, Definition>;

export interface MarkdownParts {
  readonly content: string;
  readonly parts: readonly MarkdownPart[];
  readonly definitions: Definitions;
  /** Where the last part begins, for a text that grows. */
  readonly last: Place;
}

interface List {
  /** How far what belongs to an entry is moved to the right. */
  readonly indent: number;
  /** The sign of its entries, or the one behind their number. */
  readonly mark: string;
  /** The number the last entry is shown with. */
  readonly number: number | undefined;
}

/** A place in the text, and what the lines before it leave open. */
interface Place {
  readonly at: number;
  readonly open: 'nothing' | 'paragraph' | 'table';
  readonly list: List | undefined;
  /** The first two lines of the table. */
  readonly tableHead: string;
  /** Where the paragraph or entry has begun. */
  readonly blockAt: number;
  /** A part that begins here is the rest of an entry or row, and ends where the next one begins. */
  readonly isRest: boolean;
}

interface Cut {
  readonly place: Place;
  /** How well a part can begin there: 3 where nothing goes on, 2 between entries and rows, 1 between the lines of a paragraph. */
  readonly fit: -1 | 0 | 1 | 2 | 3;
  readonly goesOn: boolean;
}

const ENTRY_RE = /^[ \t]*([-*+]|\d{1,9}([.)]))(?=[ \t]|$)/;
const HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
/** Below a paragraph it makes that a heading. */
const UNDERLINE_RE = /^ {0,3}(?:=+|-+)[ \t\r]*$/;
/** A line of a paragraph that begins with one of these could be something else at the beginning of a part. */
const OTHER_START_RE = /^[ \t]*(?:[-*+>#=~`|]|\d{1,9}[.)](?:[ \t]|$))/;
const TABLE_LINE_RE = /^[ \t|:-]+\r?$/;
const DEFINITION_RE = /^ {0,3}\[([^\[\]\n]{1,999})\]:/;
const LABEL_RE = /\[([^\[\]]{1,999})\]/g;

const BEGINNING: Place = { at: 0, open: 'nothing', list: undefined, tableHead: '', blockAt: 0, isRest: false };

const isBlank = (text: string): boolean => /^\s*$/.test(text);
const labelOf = (label: string): string => label.trim().replace(/\s+/g, ' ').toLowerCase();

/** A line without its line break, and where the next one begins. */
function lineAt(content: string, at: number): { readonly line: string; readonly end: number; readonly next: number } {
  const lineBreak = content.indexOf('\n', at);
  const end = lineBreak < 0 ? content.length : lineBreak;
  return { line: content.slice(at, end), end, next: lineBreak < 0 ? end : end + 1 };
}

function indentOf(line: string): number {
  let indent = 0;
  for (let i = 0; line[i] === ' ' || line[i] === '\t'; i += 1) indent += line[i] === '\t' ? 4 : 1;
  return indent;
}

/** Where the code ends that begins at `from`, and where the text goes on behind it. */
function endOfCode(content: string, from: number, fence: CodeFence, list: List | undefined): { readonly end: number; readonly next: number; readonly isClosed: boolean } {
  for (let at = from; at < content.length;) {
    const { line, next } = lineAt(content, at);
    const how = endsCode(line, fence);
    if (how) return { end: at, next: how === 'with' ? next : at, isClosed: true };
    // It stands in an entry of a list, and that is over.
    if (list && !isBlank(line) && indentOf(line) < list.indent) return { end: at, next: at, isClosed: true };
    at = next;
  }
  return { end: content.length, next: content.length, isClosed: false };
}

/** The same for code without such a beginning, whose lines are all moved to the right. */
function endOfIndentedCode(content: string, from: number): { readonly end: number; readonly next: number; readonly isClosed: boolean } {
  let end = from;
  for (let at = from; at < content.length;) {
    const { line, next } = lineAt(content, at);
    if (!isBlank(line)) {
      if (indentOf(line) < 4) return { end, next: end, isClosed: true };
      end = next;
    }
    at = next;
  }
  return { end, next: content.length, isClosed: false };
}

/** Where to part a line of many thousand characters: behind a link or picture, before a word, else behind a comma, as in JSON. */
function placeInLine(content: string, from: number, end: number): number {
  const at = from + PART_CHARS;
  const target = content.slice(from, at).lastIndexOf('](');
  if (target >= 0 && /^<?(?:data:|https?:)/i.test(content.slice(from + target + 2, from + target + 12))) {
    const close = content.indexOf(')', from + target);
    if (close >= at && close < end) return close + 1;
  }
  const next = content.slice(at, from + LARGEST_PART);
  const word = / (?![\s\-*+>#=~`|[\d])/.exec(next);
  if (word) return at + word.index + 1;
  const comma = next.indexOf(',');
  return comma < 0 ? cutAt(content, at) : at + comma + 1;
}

/** A footnote can have more lines, and further paragraphs that are moved to the right. */
function endOfFootnote(content: string, from: number): number {
  let end = from;
  let isAfterBlank = false;
  for (let at = from; at < content.length;) {
    const { line, next } = lineAt(content, at);
    if (isBlank(line)) isAfterBlank = true;
    else if (DEFINITION_RE.test(line) || (isAfterBlank && indentOf(line) < 2)) break;
    else end = next;
    at = next;
  }
  return end;
}

/** The list after an entry. The number of an entry is counted on from the first one, whatever stands before the others. */
function listWith(list: List | undefined, indent: number, mark: string, behindNumber: string | undefined): List {
  const goesOn = list?.number !== undefined && list.mark === behindNumber;
  return {
    indent: indent + mark.length + 1,
    mark: behindNumber ?? mark,
    number: behindNumber === undefined ? undefined : goesOn ? list.number + 1 : Number.parseInt(mark, 10),
  };
}

/**
 * The parts of a text, which together show all of it. Only what is longer than a part can look different where that ends: a
 * paragraph begins a new line, and a table shows its head again. `before` is what this gave for the beginning of a text that
 * grows: its parts stay as they are, except the last one.
 */
export function markdownParts(content: string, before?: MarkdownParts): MarkdownParts {
  const isLong = content.length > WHOLE_UP_TO;
  const isKnown = before !== undefined && (before.content.length > WHOLE_UP_TO) === isLong && content.startsWith(before.content);
  let start = isKnown ? before.last : BEGINNING;
  const parts = isKnown ? before.parts.filter(({ at }) => at < start.at) : [];
  const definitions = new Map(isKnown ? [...before.definitions].filter(([, { at }]) => at < start.at) : []);

  let { at, open, list, tableHead, blockAt, isRest } = start;
  let lineBefore = at;
  let best: Cut | undefined;
  /** What stands before the text of the part, how much of its first line is left out, and how far its lines are moved to the left. */
  let lead = '';
  let left = 0;
  let dedent = 0;
  let firstNumber: number | undefined;

  const begin = (place: Place): void => {
    start = place;
    ({ at, open, list, tableHead, blockAt, isRest } = place);
    lineBefore = at;
    best = undefined;
    lead = '';
    left = 0;
    dedent = 0;
    firstNumber = undefined;
  };
  const put = (end: number, goesOn: boolean): void => {
    const own = content.slice(start.at + left, end);
    const text = lead + (dedent > 0 ? own.replace(new RegExp(`^[ \\t]{1,${dedent}}`, 'gm'), '') : own);
    if (!isBlank(own)) parts.push({ at: start.at, text, goesOn, ...(firstNumber === undefined ? {} : { firstNumber }) });
  };
  const cut = ({ place, goesOn }: Cut): void => {
    put(place.at, goesOn);
    begin(place);
  };

  while (at < content.length) {
    const { line, end, next } = lineAt(content, at);
    if (isBlank(line)) {
      open = 'nothing';
      tableHead = '';
      lineBefore = at;
      at = next;
      continue;
    }
    const indent = indentOf(line);
    const isHeading = HEADING_RE.test(line);
    const fence = line.includes('```') || line.includes('~~~') ? codeFence(line) : undefined;
    const [, mark = '', behindNumber] = ENTRY_RE.exec(line) ?? [];
    // Within a paragraph a list of numbers only begins with 1.
    const canBegin = open !== 'paragraph' || behindNumber === undefined || Number.parseInt(mark, 10) === 1;
    const isEntry = mark !== '' && (list ? indent < list.indent : indent < 4 && canBegin);
    if (list && !isEntry && indent < list.indent && (open === 'nothing' || isHeading || fence)) list = undefined;
    if (open === 'table' && (isHeading || fence || (OTHER_START_RE.test(line) && !line.trimStart().startsWith('|')))) open = 'nothing';
    const code = fence ? endOfCode(content, next, fence, isEntry ? undefined : list)
      : open === 'nothing' && !list && indent >= 4 ? endOfIndentedCode(content, at)
      : undefined;
    const isLongCode = code !== undefined && code.end - at > LARGEST_PART;
    const definition = open === 'nothing' ? DEFINITION_RE.exec(line)?.[1] : undefined;

    if (at === start.at) {
      if (open === 'table') lead = `${tableHead}\n`;
      else if (isEntry) firstNumber = listWith(list, indent, mark, behindNumber).number;
      else if (list) {
        dedent = indent;
        isRest = true;
      } else if (open === 'paragraph') left = line.length - line.trimStart().length;
    } else {
      const isOwnPart = isLongCode || (line.length > LARGEST_PART && definition === undefined);
      if (isOwnPart || isRest || at - start.at >= PART_CHARS) {
        const isNew = !list && (open === 'nothing' || isHeading || isEntry || fence !== undefined);
        const here: Cut = {
          place: { at, open, list, tableHead, blockAt, isRest: false },
          fit: isNew ? 3
            : isEntry || open === 'table' ? 2
            : list ? 0
            : UNDERLINE_RE.test(line) ? -1
            : OTHER_START_RE.test(line) ? 0
            : 1,
          goesOn: !isNew,
        };
        if (isOwnPart || (isRest && here.fit >= 2) || (isLong && here.fit === 3)) {
          cut(here);
          continue;
        }
        // In a text that is not that long, only a paragraph is parted.
        const from = isLong ? start.at : Math.max(start.at, blockAt);
        if (isLong || (open === 'paragraph' && !list)) {
          if (best && best.place.at < from) best = undefined;
          if (at - from >= PART_CHARS && here.fit > (best?.fit ?? -1)) best = here;
          if (best && end - from > (best.fit === 0 && best.place.list ? LARGEST_ENTRY : LARGEST_PART)) {
            cut(best);
            continue;
          }
        }
      }
    }
    if (open === 'nothing' || isEntry) blockAt = at;
    if (isEntry) list = listWith(list, indent, mark, behindNumber);

    if (code) {
      if (isLongCode) {
        // This is the first line of its part. In front of the code can stand the number of an entry.
        if (fence?.lead) parts.push({ at, text: fence.lead, goesOn: true });
        const text = content.slice(fence ? next : at, code.end).replace(/\r?\n$/, '');
        parts.push({
          at: fence ? next : at,
          text: fence ? codeOf(text, fence) : text.replace(/^(?: {4}| {0,3}\t)/gm, ''),
          language: fence?.info.split(/\s/, 1)[0] ?? '',
          goesOn: false,
        });
        // What is still being written is read again from its first line.
        if (!code.isClosed) return { content, parts, definitions, last: start };
        begin({ at: code.next, open: 'nothing', list, tableHead: '', blockAt: code.next, isRest: false });
        continue;
      }
      open = 'nothing';
      lineBefore = at;
      at = code.next;
      continue;
    }

    if (definition !== undefined) {
      const label = labelOf(definition);
      if (!definitions.has(label)) {
        const definitionEnd = label.startsWith('^') ? endOfFootnote(content, next) : line.trimEnd().endsWith(']:') ? lineAt(content, next).end : end;
        definitions.set(label, { at, text: content.slice(at, definitionEnd).trimEnd() });
      }
      lineBefore = at;
      at = next;
      continue;
    }

    if (line.length > LARGEST_PART) {
      // This is the first line of its part.
      const isInTable = open === 'table';
      while (end - start.at > LARGEST_PART) {
        const place = placeInLine(content, start.at + left, end);
        put(place, true);
        begin({ at: place, open: isInTable ? 'table' : 'paragraph', list, tableHead, blockAt: place, isRest: isInTable || list !== undefined });
        if (isInTable) lead = `${tableHead}\n`;
      }
      if (!isInTable) open = 'paragraph';
      at = next;
      continue;
    }

    if (open === 'paragraph' && !list && line.includes('|') && line.includes('-') && TABLE_LINE_RE.test(line) && content.slice(lineBefore, at).includes('|')) {
      open = 'table';
      tableHead = content.slice(lineBefore, end);
    } else if (isHeading) open = 'nothing';
    else if (open === 'nothing') open = 'paragraph';
    lineBefore = at;
    at = next;
  }
  put(content.length, false);
  return { content, parts, definitions, last: start };
}

/** The text of a part with what its links and footnotes stand for, where that stands in another part. */
export function withDefinitions({ text, language }: MarkdownPart, definitions: Definitions): string {
  if (definitions.size === 0 || language !== undefined) return text;
  const named = new Set<string>();
  const look = (words: string): void => {
    for (const [, name = ''] of words.matchAll(LABEL_RE)) {
      const label = labelOf(name);
      const definition = named.has(label) ? undefined : definitions.get(label);
      if (!definition) continue;
      named.add(label);
      if (label.startsWith('^')) look(definition.text);
    }
  };
  look(text);
  const others = [...named].map((label) => definitions.get(label)!.text).filter((definition) => !text.includes(definition));
  return others.length === 0 ? text : [text, ...others].join('\n\n');
}
