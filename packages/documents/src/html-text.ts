/** What an HTML mail or a page of the web says, as plain text. */
import { changedInSteps, doAtOnce, textPieces } from '@goodvibes/sandbox/cooperative-scheduling';
import { decodeHTML } from 'entities/decode';
import { ATTRIBUTES, attribute } from './html-attribute.ts';
import { countsDownFromItsLength, entriesOfLists, openList, signOfEntry, type HtmlList } from './html-lists.ts';
import { saysItself, shownAddress } from './links.ts';

/** What stands in them is never shown. */
const HIDDEN = /^(?:script|style|title)$/;
/** On a page of the web, these are pictures, other pages, and what somebody could choose. */
const HIDDEN_ON_PAGE = /^(?:svg|template|iframe|noframes|select|datalist)$/;
/** They stand on lines of their own. */
const BLOCK = /^(?:address|article|aside|body|center|dd|div|dt|fieldset|figcaption|figure|footer|form|header|hr|main|nav|section|table|tr)$/;
const BLOCK_ON_PAGE = /^(?:caption|details|dialog|hgroup|legend|search|summary)$/;
/** With an empty line before and behind them. */
const PARAGRAPH = /^(?:p|h[1-6]|ul|ol|dl|blockquote|pre)$/;
/** Nothing stands in them, so they never end. */
const EMPTY = /^(?:area|base|br|col|hr|img|input|link|meta|source|wbr)$/;
const KEEPS_LINES = /white-space\s*:\s*(?:pre|break-spaces)/i;

/** Letters without a look of their own, with which newsletters fill the preview of a mail. */
const UNSEEN = '\\u00ad\\u034f\\u200b-\\u200d\\u2060\\ufeff';
const SPACE = ' \\t\\r\\n\\f\\u00a0\\u2007';
const SPACES = new RegExp(`[${SPACE}]+(?:[${UNSEEN}]+[${SPACE}]+)*`, 'g');
const SEEN = new RegExp(`[^${UNSEEN}${SPACE}]`);

/** Stands for a picture while a page is read. No text can hold it: Unicode keeps this code free for use inside a program. */
const PICTURE = '\ufdd0';
const SAID = new RegExp(`[^${UNSEEN}${SPACE}${PICTURE}]`);

/** A border that can be seen, in the style of a cell. */
const CELL_BORDER = /(?:^|;)\s*border(?:-(?:top|right|bottom|left|style))?\s*:(?!(?:[^;]*\s)?0(?:px|pt)?(?:[\s;]|$))[^;]*\b(?:solid|dashed|dotted|double)\b/i;

/** Whether nothing stands in it, as in `<svg class="gap"/>`. In `<svg class=gap/>` the sign belongs to the value. */
function endsItself(tag: string): boolean {
  if (!tag.endsWith('/')) return false;
  const last = [...tag.matchAll(ATTRIBUTES)].at(-1);
  return !last || last.index + last[0].length < tag.length;
}

/** Such a template is what the element around it looks like, with the content of that in it. */
const isShownTemplate = (tag: string, name: string): boolean => name === 'template' && attribute(tag, 'shadowrootmode') !== undefined;

/** A longer tag holds a file, as a rule a picture. */
const LONG_TAG = 16 * 1024;

/** A tag without the files that stand in it, which can have many megabytes and say nothing. */
function withoutFiles(tag: string): string {
  if (tag.length <= LONG_TAG) return tag;
  const file = /=\s*(["'])\s*data:/gi;
  let rest = '';
  for (let at = 0; ;) {
    file.lastIndex = at;
    const [, sign] = file.exec(tag) ?? [];
    const end = sign === undefined ? -1 : tag.indexOf(sign, file.lastIndex);
    if (end === -1) return rest + tag.slice(at);
    rest += tag.slice(at, file.lastIndex);
    at = end;
  }
}

/** Where the tag that began before `from` ends; -1 when it never does. */
function tagEnd(html: string, from: number): number {
  let before = '';
  for (let i = from; i < html.length; i += 1) {
    const sign = html[i]!;
    if (sign === '>') return i;
    if ((sign === '"' || sign === "'") && before === '=') {
      i = html.indexOf(sign, i + 1);
      if (i === -1) return -1;
    }
    if (sign > ' ') before = sign;
  }
  return -1;
}

/** Tags in front of which a browser ends an svg that is still open. */
const ENDS_SVG = /^(?:b|big|blockquote|body|br|center|code|dd|div|dl|dt|em|embed|h[1-6]|head|hr|i|img|li|listing|menu|meta|nobr|ol|p|pre|ruby|s|small|span|strike|strong|sub|sup|table|tt|u|ul|var)$/;
/** HTML can stand in these parts of an svg. */
const HOLDS_HTML = /^(?:foreignobject|desc|title)$/;
/** They end the cell of a table that an svg stands in, also from inside such a part. */
const PART_OF_TABLE = /^(?:caption|col|colgroup|tbody|td|tfoot|th|thead|tr)$/;

/** Where the svg ends that began before `from`, also when it is never closed; -1 when nothing comes behind it. */
function* svgEnd(html: string, from: number): Generator<void, number> {
  const next = /<(?:!--|!\[CDATA\[|(\/?)([a-z][^\s/>]*))/gi;
  /** What is open in it, the last one at the end, and how many of each name are. */
  const open: string[] = [];
  const numbers = new Map<string, number>();
  let withHtml = 0;
  let tags = 0;
  next.lastIndex = from;
  for (let found = next.exec(html); found; found = next.exec(html)) {
    tags += 1;
    if (tags % TAGS_AT_ONCE === 0) yield;
    const { 0: start, 1: slash, 2: written, index } = found;
    const name = written?.toLowerCase();
    if (name === undefined) {
      const end = html.indexOf(start === '<!--' ? '-->' : ']]>', index + 2);
      if (end === -1) return -1;
      next.lastIndex = end + 3;
      continue;
    }
    const isClosing = slash === '/';
    if (isClosing && name === 'svg') return index;
    const isOpen = Boolean(numbers.get(name));
    // What closes without being open in it is what the svg stands in, unless only an svg has such parts.
    const isBehind = isClosing
      ? !isOpen && (withHtml === 0 ? !HOLDS_HTML.test(name) : name === 'table' || PART_OF_TABLE.test(name))
      : (withHtml === 0 && ENDS_SVG.test(name)) || (PART_OF_TABLE.test(name) && !numbers.get('table'));
    if (isBehind) return index;
    const end = tagEnd(html, index + 1);
    if (end === -1) return -1;
    next.lastIndex = end + 1;
    if (isClosing) {
      // It also closes what is still open in it.
      for (const closed of isOpen ? open.splice(open.lastIndexOf(name)) : []) {
        numbers.set(closed, numbers.get(closed)! - 1);
        if (HOLDS_HTML.test(closed)) withHtml -= 1;
      }
      continue;
    }
    const tag = html.slice(index + 1, end);
    if (withHtml === 0 && name === 'font' && ['color', 'face', 'size'].some((look) => attribute(tag, look) !== undefined)) return index;
    if (endsItself(tag)) continue;
    open.push(name);
    numbers.set(name, (numbers.get(name) ?? 0) + 1);
    if (HOLDS_HTML.test(name)) withHtml += 1;
  }
  return -1;
}

/** Where a link on a page of the web goes; undefined for one that only goes to another place on it. */
function addressOn(page: URL, href: string): string | undefined {
  const to = URL.parse(href, page.href);
  if (!to) return undefined;
  const isSame = to.hash !== '' && to.href.slice(0, -to.hash.length) === page.href.slice(0, page.href.length - page.hash.length);
  return isSame || href.trim() === '' || href.trim() === '#' ? undefined : shownAddress(to.href);
}

/** What stands before an entry of a list, a heading or a cell. */
const SIGNS = /^\s*(?:(?:-|\||-?[\da-z]+\.|#+) )*/i;

/** A text from which marks are taken out, without the empty line or the second space they would leave. */
export class TextWithoutMarks {
  private readonly pieces: string[] = [];
  private last = '\n';
  length = 0;

  /** Add the text up to the next mark. Returns how much of its start was left out. */
  add(text: string, isBehindMark: boolean): number {
    const kept = !isBehindMark ? text
      : this.last === '\n' ? text.trimStart()
      : this.last === ' ' && text.startsWith(' ') ? text.slice(1)
      : text;
    if (kept) this.last = kept.at(-1)!;
    this.pieces.push(kept);
    this.length += kept.length;
    return text.length - kept.length;
  }

  toString(): string {
    return this.pieces.join('').trimEnd();
  }
}

/** Writes text the way a page shows it. */
class Page {
  /** What was written since it was taken last, with a mark for each picture. */
  text = '';
  /** How many lines ended behind the last thing that can be seen. */
  private ends = 2;
  private endsInSpace = true;
  /** The line holds nothing but a space that is there to be seen. */
  private isEmptyLine = false;
  /** Comes before the next thing that can be seen. */
  private sign = '';
  /**
   * The open cell of a table whose rows are lines of their own: how many cells began since something was written, and
   * after how many line ends the next thing in this one comes. With an empty line in its text, a cell is a part of the
   * page that stands beside others, such as the box of an offer. What follows is no column then, and comes `isBehindPart`.
   */
  private cell: { before: number; ends: 0 | 1 | 2; hasText: boolean; isPart: boolean; readonly isBehindPart: boolean } | undefined;

  get isInLine(): boolean {
    return this.ends === 0;
  }

  /** Begin with a sign what comes next, if something comes. */
  begin(sign: string): void {
    this.sign = sign;
  }

  /** Go on in the next cell of the row. Lines at the end of the last one are left out. */
  nextCell(isFirst: boolean): void {
    const last = isFirst ? undefined : this.cell;
    const isBehindPart = last !== undefined && (last.isPart || (last.isBehindPart && !last.hasText));
    const before = isFirst || isBehindPart ? 0 : (last?.before ?? 0) + 1;
    this.cell = { before, ends: isBehindPart ? 2 : 0, hasText: false, isPart: false, isBehindPart };
  }

  endRow(): void {
    this.cell = undefined;
  }

  /** Write what comes before the next text in the cell. */
  private beginInCell(): void {
    const { cell } = this;
    if (!cell) return;
    if (cell.before > 0) {
      this.text += `${this.endsInSpace ? '' : ' '}${'| '.repeat(cell.before)}`;
      this.ends = 0;
      this.endsInSpace = true;
    } else if (cell.hasText || cell.isBehindPart) {
      while (this.ends < cell.ends) this.line();
      cell.isPart ||= cell.hasText && cell.ends === 2;
    }
    cell.before = 0;
    cell.ends = 0;
    cell.hasText = true;
  }

  words(raw: string): void {
    const words = raw.replaceAll(PICTURE, '').replace(SPACES, ' ');
    if (!SEEN.test(words)) {
      if (this.ends > 0) this.isEmptyLine ||= raw.includes('\u00a0');
      else if (words.includes(' ')) this.space();
      return;
    }
    this.beginInCell();
    this.text += this.sign + (this.endsInSpace ? words.trimStart() : words);
    this.sign = '';
    this.ends = 0;
    this.isEmptyLine = false;
    this.endsInSpace = words.endsWith(' ');
  }

  /** Text whose spaces and lines count. */
  asWritten(raw: string): void {
    const text = raw.replaceAll(PICTURE, '').replaceAll('\u00a0', ' ');
    const said = text.trimEnd().length;
    const ends = text.slice(said).split('\n').length - 1;
    if (said > 0) {
      this.beginInCell();
      this.text += this.sign;
      this.sign = '';
    } else if (this.cell && ends > 0) {
      this.block(1);
      return;
    }
    this.text += text;
    this.ends = said > 0 ? ends : this.ends + ends;
    this.endsInSpace = said < text.length;
    this.isEmptyLine = false;
  }

  picture(): void {
    if (this.cell) this.cell.hasText = true;
    this.text += this.endsInSpace ? `${PICTURE} ` : ` ${PICTURE} `;
    this.ends = 0;
    this.isEmptyLine = false;
    this.endsInSpace = true;
  }

  space(): void {
    if (this.endsInSpace || this.ends > 0) return;
    this.text += ' ';
    this.endsInSpace = true;
  }

  private line(): void {
    this.text += '\n';
    this.ends += 1;
    this.endsInSpace = true;
    this.isEmptyLine = false;
  }

  endLine(): void {
    if (this.cell) this.cell.ends = this.cell.ends === 0 ? 1 : 2;
    else this.line();
  }

  /** Go on in a new line, or behind an empty one. */
  block(ends: 1 | 2): void {
    if (this.sign) return;
    if (this.cell) {
      if (this.cell.ends < ends) this.cell.ends = ends;
      return;
    }
    if (this.isEmptyLine) this.line();
    while (this.ends < ends) this.line();
  }

  /** Put something behind what was written, before the spaces and lines at its end. */
  behind(what: string): void {
    const said = this.text.trimEnd();
    if (said.length === this.text.length) this.endsInSpace = false;
    this.text = `${said} ${what.replaceAll(PICTURE, '')}${this.text.slice(said.length)}`;
  }

  take(): string {
    const { text } = this;
    this.text = '';
    return text;
  }
}

/** A picture of the mail itself that its HTML shows. */
export interface ShownPicture {
  /** `image1@host`, as the HTML writes it. */
  readonly id: string;
  /** Before which character of the text it stands. */
  readonly at: number;
}

export interface PageText {
  readonly text: string;
  /** In their order. */
  readonly pictures: readonly ShownPicture[];
}

interface ReadOptions extends HtmlTextOptions {
  readonly showsPictures?: boolean;
  /** Where a page of the web comes from. Its headings and all its tables are shown as such. */
  readonly from?: URL;
}

/** An open table. */
interface OpenTable {
  /** Whether it holds data, or only puts parts of the page beside each other. Undefined while nothing has shown it. */
  use: 'data' | 'layout' | undefined;
  /** Its open row has a cell. */
  hasCell: boolean;
}

function openTable(tag: string): OpenTable {
  const border = attribute(tag, 'border');
  const use = /^(?:presentation|none)$/i.test(attribute(tag, 'role')?.trim() ?? '') ? 'layout'
    : border !== undefined && !/^\s*0/.test(border) ? 'data'
    : undefined;
  return { use, hasCell: false };
}

/** After so many tags of a page or so much of it, something else has its turn. */
const TAGS_AT_ONCE = 256;
const CHARS_AT_ONCE = 64 * 1024;

function* read(
  html: string,
  options: ReadOptions,
  repeated: ReadonlySet<string>,
): Generator<void, PageText & { readonly title: string; readonly again: ReadonlySet<string> }> {
  let from = options.from;
  let title = '';
  const lists: HtmlList[] = [];
  let entries: ReadonlyMap<number, number> | undefined;
  /** The first one is for cells without a table. */
  const tables: [OpenTable, ...OpenTable[]] = [{ use: undefined, hasCell: false }];
  let tags = 0;
  const page = new Page();
  const parts: string[] = [];
  const shown: string[] = [];
  /** `alts`: what the pictures in it say for themselves. */
  let link: { readonly address: string; readonly alts: string[] } | undefined;
  const withText = new Set<string>();
  const withoutText = new Set<string>();
  /** Since the link began, only its own text was written. */
  const endLink = (): void => {
    if (!link) return;
    const { address } = link;
    const alt = link.alts.filter(Boolean).join(' ');
    link = undefined;
    const hasText = SAID.test(page.text);
    if (!hasText && !alt) {
      const isKnown = repeated.has(address) || (from !== undefined && (withText.has(address) || withoutText.has(address)));
      withoutText.add(address);
      if (!isKnown) page.words(` <${address}> `);
      return;
    }
    if (!hasText) page.words(alt);
    withText.add(address);
    const said = page.text.replaceAll(PICTURE, '');
    if (!saysItself(said.replace(SIGNS, ''), address)) page.behind(`<${address}>`);
  };

  /** The element inside which spaces and lines count, and how many of its name are open. */
  let kept: { readonly name: string; open: number } | undefined = options.keepsLines ? { name: '', open: 1 } : undefined;
  let gap: 1 | 2 = 2;
  /** Hidden elements that no longer end anywhere. */
  const endless = new Set<string>();
  let at = 0;
  const write = function* (until: number): Generator<void> {
    if (until <= at) return;
    for (const piece of textPieces(html.slice(at, until), CHARS_AT_ONCE)) {
      const raw = decodeHTML(piece);
      if (kept) page.asWritten(raw.replace(/\r\n?/g, '\n'));
      else page.words(raw);
      if (piece.length >= CHARS_AT_ONCE) yield;
    }
  };
  let open = html.indexOf('<');
  let restedAt = 0;
  while (open !== -1) {
    tags += 1;
    if (tags % TAGS_AT_ONCE === 0 || open - restedAt >= CHARS_AT_ONCE) {
      restedAt = open;
      yield;
    }
    const next = html[open + 1] ?? '';
    if (!/[a-z/!?]/i.test(next)) {
      open = html.indexOf('<', open + 1);
      continue;
    }
    yield* write(open);
    const isComment = html.startsWith('!--', open + 1);
    const end = isComment ? html.indexOf('-->', open + 2) : tagEnd(html, open + 1);
    at = end === -1 ? html.length : end + (isComment ? 3 : 1);
    const tag = isComment || end === -1 ? '' : withoutFiles(html.slice(open + 1, end));
    const isClosing = next === '/';
    const name = /^\/?([a-z][^\s/>]*)/i.exec(tag)?.[1]?.toLowerCase() ?? '';

    const isHidden = HIDDEN.test(name) || (from !== undefined && HIDDEN_ON_PAGE.test(name));
    if (isHidden && !isClosing && !endless.has(name) && !endsItself(tag) && !isShownTemplate(tag, name)) {
      const close = new RegExp(`</${name}(?=[\\s/>])`, 'gi');
      close.lastIndex = at;
      const hiddenTo = name === 'svg' ? yield* svgEnd(html, at) : close.exec(html)?.index ?? -1;
      if (hiddenTo !== -1 && name === 'title') title ||= decodeHTML(html.slice(at, hiddenTo)).replace(/\s+/g, ' ').trim();
      if (hiddenTo !== -1) at = hiddenTo;
      else if (name === 'script' || name === 'style') at = html.length;
      else endless.add(name);
    }
    if (kept?.name === name) {
      kept.open += isClosing ? -1 : 1;
      if (kept.open === 0) kept = undefined;
    } else if (!kept && !isClosing && (name === 'pre' || (KEEPS_LINES.test(tag) && !EMPTY.test(name)))) {
      kept = { name, open: 1 };
    }
    if (name === 'a') {
      endLink();
      const href = isClosing ? undefined : attribute(tag, 'href');
      const address = href === undefined ? undefined : from ? addressOn(from, href) : shownAddress(href);
      if (address) {
        parts.push(page.take());
        link = { address, alts: from ? [attribute(tag, 'aria-label')?.trim() ?? ''] : [] };
      }
    } else if (name === 'br') {
      page.endLine();
    } else if (name === 'img') {
      const picture = options.showsPictures ? /^cid:(.*)$/is.exec(attribute(tag, 'src') ?? '')?.[1] : undefined;
      const alt = attribute(tag, 'alt')?.trim() ?? '';
      if (picture !== undefined) {
        page.picture();
        shown.push(picture);
      } else if (link) {
        link.alts.push(alt);
      } else if (from && alt) {
        page.words(` [Picture: ${alt}] `);
      }
    } else if (name === 'base' && from) {
      from = URL.parse(attribute(tag, 'href') ?? '', from.href) ?? from;
    } else if (name === 'td' || name === 'th') {
      const table = tables.at(-1)!;
      if (!isClosing && (name === 'th' || CELL_BORDER.test(attribute(tag, 'style') ?? ''))) table.use ??= 'data';
      if (table.use === 'data') {
        if (!isClosing) page.nextCell(!table.hasCell);
      } else if (from && !isClosing && table.hasCell && page.isInLine) page.words(' | ');
      else page.space();
      if (!isClosing) table.hasCell = true;
    } else if (PARAGRAPH.test(name)) {
      // Outlook writes every line as a paragraph without space around it.
      if (!isClosing) gap = name === 'p' && /\bMso|margin(?:-top|-bottom)?\s*:\s*0/i.test(tag) ? 1 : 2;
      const isList = name === 'ul' || name === 'ol';
      if (isList && isClosing) lists.pop();
      page.block(lists.length > 0 ? 1 : gap);
      if (isList && !isClosing) {
        if (countsDownFromItsLength(name, tag)) entries ??= yield* entriesOfLists(html, open);
        lists.push(openList(name, tag, entries?.get(open)));
      }
      if (from && /^h\d$/.test(name)) page.begin(isClosing ? '' : `${'#'.repeat(Number(name[1]))} `);
    } else if (name === 'li') {
      page.begin('');
      page.block(1);
      const sign = isClosing ? '' : signOfEntry(lists.at(-1), tag);
      if (sign) page.begin(`${'  '.repeat(Math.max(0, lists.length - 1))}${sign}`);
    } else if (BLOCK.test(name) || (from && BLOCK_ON_PAGE.test(name))) {
      if (name === 'tr' || name === 'table') page.endRow();
      page.block(1);
      if (name === 'tr') tables.at(-1)!.hasCell = false;
      else if (name === 'table' && !isClosing) {
        // What has a table in it isn't one of data.
        if (tables.at(-1)!.hasCell) tables.at(-1)!.use = 'layout';
        tables.push(openTable(tag));
      } else if (name === 'table' && tables.length > 1) tables.pop();
    }
    open = html.indexOf('<', at);
  }
  yield* write(html.length);
  endLink();
  parts.push(page.take());
  // No spaces at the end of a line, and never more than one empty line
  const marked = (yield* changedInSteps(parts.join(''), (piece) => piece.replace(/(?<![ \t])[ \t]*\n[ \t\n]*/g, (ends) => {
    const last = ends.lastIndexOf('\n');
    return `${ends.indexOf('\n') === last ? '\n' : '\n\n'}${ends.slice(last + 1)}`;
  }))).trim();
  const text = new TextWithoutMarks();
  const places = marked.split(PICTURE).map((piece, i) => {
    text.add(piece, i > 0);
    return text.length;
  });
  const said = text.toString();
  return {
    title,
    text: said,
    pictures: shown.map((id, i) => ({ id, at: Math.min(places[i]!, said.length) })),
    again: new Set([...withoutText].filter((address) => withText.has(address) && !repeated.has(address))),
  };
}

export interface HtmlTextOptions {
  /** Lines and spaces are shown as they are written, for a text that isn't only HTML. */
  readonly keepsLines?: boolean;
}

function* readPage(html: string, options: ReadOptions): Generator<void, PageText> {
  const page = yield* read(html, options, new Set());
  return page.again.size > 0 ? yield* read(html, options, page.again) : page;
}

export interface WebPageText {
  /** Empty when it has none. */
  readonly title: string;
  readonly text: string;
}

/**
 * The title and the text of a page of the web, in steps for `doInSteps`. Headings begin with `#`, `|` stands between the
 * cells of every table, and links have their whole address.
 */
export function* webPageText(html: string, url: string): Generator<void, WebPageText> {
  const { title, text } = yield* read(html, { from: new URL(url) }, new Set());
  return { title, text };
}

/**
 * The text of a page. The entries of lists begin with `-` or their number, and `|` stands between the cells of a table with
 * data. Where a link goes stands behind its words, `the offer <https://shop.example/offer>`, unless they are the address
 * already. A link that is only a picture is left out when another one goes to the same place.
 */
export function stripHtmlToText(html: string, options: HtmlTextOptions = {}): string {
  return doAtOnce(readPage(html, options)).text;
}

/** The same for the HTML of a mail in steps for `doInSteps`, with the places of the pictures that come with the mail. */
export function htmlMailText(html: string): Generator<void, PageText> {
  return readPage(html, { showsPictures: true });
}
