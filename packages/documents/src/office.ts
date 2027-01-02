/** What a Word, Excel or PowerPoint file says, without its looks. Of a long one it comes piece by piece. */
import { Archive, DamagedDocument, elementsOf, holdsNothing, LONGEST_PART, partsOf, type ArchiveOptions, type Keeps } from './archive.ts';
import { blockText, BlockReader, linesOf, noteMark, type BlockOptions, type DocxBlock, type Remark } from './docx-blocks.ts';
import { drawnIn } from './drawings.ts';
import { shownTarget, targetOfFormula, withAddress } from './links.ts';
import { cellStyle, shownNumber, shownText, type CellStyle } from './excel-number-format.ts';
import { linksOf, mainPart, partsInOrder, relationsOf, targetsOf, type Relation } from './office-parts.ts';
import { marksFor, placeMarks, type Place, type PlaceMarks, type SlideMarks } from './slide-numbers.ts';
import { WordStyles } from './word-styles.ts';
import { attribute, decodeXmlEntities, elementsIn, isOn, readXml, relationId, rootTag, withoutRawTexts, XmlReader } from './xml.ts';

export type OfficeKind = 'docx' | 'xlsx' | 'pptx';

export interface DocxNote {
  readonly kind: 'header' | 'footer' | 'footnote' | 'endnote' | 'comment';
  /** With which the text refers to it. A header or footer has none. */
  readonly id: string;
  readonly author?: string | undefined;
  readonly text: string;
}

interface ParsedDocument {
  /** Some of it isn't what it was when the file was saved, so words, numbers or rows can be missing or wrong. */
  readonly isDamaged?: boolean | undefined;
}

export interface ParsedDocxDocument extends ParsedDocument {
  readonly kind: 'docx';
  readonly blocks: readonly DocxBlock[];
  readonly notes: readonly DocxNote[];
}

export interface PptxSlide {
  readonly index: number;
  /** Its first text; missing when it says nothing. */
  readonly title?: string | undefined;
  /** Its other texts. */
  readonly paragraphs: readonly string[];
  /** The speaker's notes. */
  readonly notes?: readonly string[] | undefined;
  readonly comments?: readonly string[] | undefined;
  /** What stands on all slides that are made like this one. */
  readonly background?: readonly string[] | undefined;
}

export interface ParsedPptxDocument extends ParsedDocument {
  readonly kind: 'pptx';
  readonly slides: readonly PptxSlide[];
}

async function allOf<T>(some: AsyncIterable<T>, archive: Archive): Promise<readonly T[]> {
  const all: T[] = [];
  for await (const one of some) {
    archive.keeps(one);
    all.push(one);
  }
  return all;
}

/** Reads a part that can be long while it is unpacked. `take`: takes out of the reader what is whole by then. */
async function* readOf<T>(archive: Archive, path: string, reader: BlockReader, take: () => readonly T[]): AsyncGenerator<T> {
  const xml = new XmlReader(reader);
  let said = 0;
  let without = 0;
  for await (const piece of archive.pieces(path)) {
    xml.push(piece);
    without = reader.said > said ? 0 : without + piece.length;
    said = reader.said;
    if (without - xml.waiting > LONGEST_PART) throw holdsNothing();
    yield* take();
  }
  try {
    xml.end();
  } finally {
    reader.end();
    yield* take();
  }
}

/** What the paragraphs, tables, charts and so on in a part say that is read as a whole. */
async function blocksIn(archive: Archive, path: string, relations: ReadonlyMap<string, Relation>, options: BlockOptions = {}): Promise<{ readonly blocks: readonly DocxBlock[]; readonly xml: string }> {
  const xml = await archive.text(path);
  const reader = new BlockReader({ drawn: options.drawn ?? await drawnIn(archive, relations), links: linksOf(relations), ...options });
  readXml(xml, reader);
  return { blocks: reader.blocks, xml };
}

/** What is noted in a part of Excel or PowerPoint, such as comments, each in an element with one of these names. */
async function remarksIn(archive: Archive, path: string, names: readonly string[]): Promise<readonly Remark[]> {
  const reader = new BlockReader({ remarks: names, links: linksOf(await relationsOf(archive, path)) });
  readXml(await archive.text(path), reader);
  return reader.takeRemarks().filter(({ text }) => text !== '');
}

/** One line for a remark on a cell or a slide. */
const remarkLine = (what: string, author: string | undefined, text: string): string => `${what}${author ? ` by ${author}` : ''}: ${text}`;

// --- Word ------------------------------------------------------------------------------------------

/** A Word file. First its text is read, then what belongs to it. */
export class WordFile {
  private readonly reader: BlockReader;

  private constructor(
    private readonly archive: Archive,
    private readonly main: string,
    private readonly relations: ReadonlyMap<string, Relation>,
    private readonly styles: WordStyles,
    drawn: Map<string, readonly DocxBlock[]>,
  ) {
    this.reader = new BlockReader({ drawn, links: linksOf(relations), starts: styles.starts, inParts: true });
  }

  static async open(archive: Archive): Promise<WordFile> {
    const main = await mainPart(archive, 'word/document.xml');
    if (!archive.has(main)) throw new DamagedDocument('The file is damaged: its text is missing.');
    const relations = await relationsOf(archive, main);
    return new WordFile(archive, main, relations, await WordStyles.of(archive, relations), await drawnIn(archive, relations));
  }

  /** The headings, paragraphs and tables, in their order. A long table comes in parts. */
  async *blocks(): AsyncGenerator<DocxBlock> {
    yield* readOf(this.archive, this.main, this.reader, () => this.reader.blocks.splice(0));
    const { problem } = this.styles;
    if (problem !== undefined) yield { kind: 'paragraph', text: `[The numbers of its lists and headings can be missing here. ${problem}]` };
  }

  /** All of them, each table as a whole. */
  async allBlocks(): Promise<readonly DocxBlock[]> {
    const blocks: DocxBlock[] = [];
    /** Those of the last table. */
    let rows: Array<readonly string[]> = [];
    for await (const block of this.blocks()) {
      this.archive.keeps(block);
      if (block.kind === 'table') {
        if (block.goesOn) {
          for (const row of block.rows) rows.push(row);
          continue;
        }
        rows = [...block.rows];
      }
      blocks.push(block.kind === 'table' ? { kind: 'table', rows } : block);
    }
    return blocks;
  }

  allNotes(): Promise<readonly DocxNote[]> {
    return allOf(this.notes(), this.archive);
  }

  /** Its headers and footers, each different one once, then the footnotes, endnotes and comments. */
  async *notes(): AsyncGenerator<DocxNote> {
    const { archive, relations, styles: { starts } } = this;
    const [settings] = targetsOf(relations, 'settings');
    const [evenPages] = settings === undefined || this.reader.onEvenPages.size === 0 ? [] : elementsIn(await archive.text(settings), 'evenAndOddHeaders');
    const said = new Set<string>();
    for (const id of [...this.reader.onPages, ...(evenPages && isOn(evenPages.tag) ? this.reader.onEvenPages : [])]) {
      const { type: kind, target } = relations.get(id) ?? {};
      if ((kind !== 'header' && kind !== 'footer') || target === undefined) continue;
      const text = linesOf((await blocksIn(archive, target, await relationsOf(archive, target), { starts })).blocks);
      if (text === '' || said.has(`${kind} ${text}`)) continue;
      said.add(`${kind} ${text}`);
      yield { kind, id: '', text };
    }
    for (const kind of ['footnote', 'endnote', 'comment'] as const) {
      const [path] = targetsOf(relations, `${kind}s`);
      if (path === undefined) continue;
      const targets = await relationsOf(archive, path);
      const reader = new BlockReader({ remarks: [kind], drawn: await drawnIn(archive, targets), links: linksOf(targets), starts });
      for await (const { tag, text } of readOf(archive, path, reader, () => reader.takeRemarks())) {
        // The line above the footnotes is stored as one of them.
        if (text === '' || /separator|continuationNotice/i.test(attribute(tag, 'type') ?? '')) continue;
        yield { kind, id: attribute(tag, 'id') ?? '', author: attribute(tag, 'author'), text };
      }
    }
  }
}

export function noteText({ kind, id, author, text }: DocxNote): string {
  const mark = kind === 'header' ? 'Header' : kind === 'footer' ? 'Footer' : noteMark(kind, id);
  return `${mark}: ${author ? `${author}: ` : ''}${text}`;
}

export async function parseDocxDocument(bytes: Uint8Array, options: ArchiveOptions = {}): Promise<ParsedDocxDocument> {
  const archive = await Archive.open(partsOf(bytes), options);
  const file = await WordFile.open(archive);
  return { kind: 'docx', blocks: await file.allBlocks(), notes: await file.allNotes(), isDamaged: archive.isDamaged };
}

// --- Excel -----------------------------------------------------------------------------------------

/** No sheet has more in Excel or LibreOffice. */
const MOST_COLUMNS = 16_384;
const MOST_ROWS = 1_048_576;
const BLANK = 32;
const SLASH = 47;
const TAG_END = 62;

/** The column of a cell like "B7", from 0 on; `undefined` when the letters are missing. */
function columnOf(cell: string): number | undefined {
  let column = 0;
  for (let i = 0; i < cell.length; i += 1) {
    const letter = cell.charCodeAt(i) - 64;
    if (letter < 1 || letter > 26) break;
    column = column * 26 + letter;
  }
  return column === 0 ? undefined : column - 1;
}

/** How the cells of each style are shown, where that is more than the number or text in them. */
function cellStyles(xml: string): readonly (CellStyle | undefined)[] {
  const formats = new Map<number, string>();
  /** Many styles have the same format. */
  const read = new Map<number, CellStyle | undefined>();
  const styles: Array<CellStyle | undefined> = [];
  let isOfCells = false;
  readXml(xml, {
    wantsText: false,
    open: (name, tag) => {
      if (name === 'cellXfs') isOfCells = true;
      else if (name === 'numFmt') formats.set(Number(attribute(tag, 'numFmtId')), attribute(tag, 'formatCode') ?? '');
      else if (name === 'xf' && isOfCells) {
        const id = Number(attribute(tag, 'numFmtId') ?? '0');
        if (!read.has(id)) read.set(id, cellStyle(id, formats.get(id)));
        styles.push(read.get(id));
      }
    },
    close: (name) => { if (name === 'cellXfs') isOfCells = false; },
    text: () => {},
  });
  return styles;
}

/** Without how Japanese words are read, which Excel shows only as a small aid. */
function withoutAids(xml: string): string {
  let shown = '';
  let from = 0;
  for (let at = xml.indexOf('<rPh'); at >= 0; at = xml.indexOf('<rPh', from)) {
    shown += xml.slice(from, at);
    const open = xml.indexOf('>', at);
    const isEmpty = open > 0 && xml.charCodeAt(open - 1) === SLASH;
    const end = isEmpty ? open : xml.indexOf('</rPh>', at);
    if (end < 0) return shown;
    from = end + (isEmpty ? 1 : '</rPh>'.length);
  }
  return shown + xml.slice(from);
}

/** So Excel writes what XML has no sign for, such as the end of a line on Windows. */
function withItsSigns(written: string): string {
  const text = written.includes('_x') ? written.replace(/_x([\da-f]{4})_/gi, (_whole, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))).replace(/\r\n?/g, '\n') : written;
  return text.includes('\0') ? text.replaceAll('\0', '') : text;
}

/** The text of a cell. */
function cellText(xml: string): string {
  let shown = xml.includes('<rPh') ? withoutAids(xml) : xml;
  if (shown.includes('<![')) shown = withoutRawTexts(shown);
  let text = '';
  for (let at = shown.indexOf('<t'); at >= 0; at = shown.indexOf('<t', at + 2)) {
    const after = shown.charCodeAt(at + 2);
    if (after > BLANK && after !== TAG_END) continue;
    const open = shown.indexOf('>', at);
    const end = shown.indexOf('<', open);
    if (open > 0 && end > 0 && shown.charCodeAt(open - 1) !== SLASH) text += decodeXmlEntities(shown.slice(open + 1, end));
  }
  return withItsSigns(text);
}

/** A short value from the attributes of a tag. There are millions of them in a large sheet, which patterns are too slow for. */
function shortAttribute(attributes: string, name: string): string {
  const sign = `${name}="`;
  let at = attributes.indexOf(sign);
  while (at > 0 && attributes.charCodeAt(at - 1) > 32) at = attributes.indexOf(sign, at + 1);
  return at <= 0 ? '' : attributes.slice(at + sign.length, attributes.indexOf('"', at + sign.length));
}

/** Where cells go, by their numbers. `cell`: its name, or those of the first and the last one. */
type SheetLinks = Map<number, { readonly cell: string; readonly address: string }>;

/** One number for each cell of a sheet. */
const numberOfCell = (row: number, column: number): number => row * MOST_COLUMNS + column;

/** Where the formula of a cell goes, if it is a link. */
const linkInFormula = (cell: string): string | undefined => targetOfFormula(decodeXmlEntities(/^<f[^>]*>([^<]*)/.exec(cell)?.[1] ?? ''));

/** Longer than the tag that begins or ends the list of links. */
const LINKS_TAG = 100;

/** The list of the links in the text of a sheet; empty when it has none. */
async function linkList(pieces: AsyncIterable<string>): Promise<string> {
  const closing = /<\/(?:[\w.-]+:)?hyperlinks>/;
  const list: string[] = [];
  let seam = '';
  /** How much came without any rows. Who reads them refuses a sheet that goes on like this. */
  let without = 0;
  for await (const piece of pieces) {
    seam = seam.slice(-LINKS_TAG) + piece;
    if (list.length > 0) list.push(piece);
    else {
      const at = seam.includes('hyperlinks') ? seam.search(/<(?:[\w.-]+:)?hyperlinks[\s>]/) : -1;
      if (at >= 0) list.push(seam = seam.slice(at));
    }
    if (list.length > 0 && closing.test(seam)) {
      const text = list.join('');
      const end = closing.exec(text);
      return end ? text.slice(0, end.index + end[0].length) : '';
    }
    without = list.length === 0 && piece.includes('row') ? 0 : without + piece.length;
    if (without > LONGEST_PART) return '';
  }
  return '';
}

/** What the codes in a printed line stand for. The others are looks. */
const PRINTED: Readonly<Record<string, string>> = { '&': '&', L: '\n', C: '\n', R: '\n', P: '[page]', N: '[pages]', D: '[date]', T: '[time]', F: '[file]', A: '[sheet]' };

/** Excel allows 255 characters. */
const LONGEST_PRINTED = 100_000;

/** What is printed above and below a sheet, each different line once. */
function printedLines(xml: string): readonly string[] {
  const tag = rootTag(xml);
  const isUsed = (which: string): boolean => /^(?:1|true|on)$/.test(attribute(tag, which) ?? '');
  const sides = ['odd', ...(isUsed('differentFirst') ? ['first'] : []), ...(isUsed('differentOddEven') ? ['even'] : [])];
  return [...new Set(elementsIn(xml, ...sides.flatMap((side) => [`${side}Header`, `${side}Footer`])).flatMap(({ name, text }) => {
    if (text.length > LONGEST_PRINTED) return '[A printed line of this sheet is too long to be real.]';
    const inWords = (words: Readonly<Record<string, string>>): string =>
      text.replace(/&(?:"[^"]*"|K(?:[\dA-F]{6}|\d\d[+-]\d{3})|\d+|([&A-Z]))/gi, (_whole, code?: string) => words[code?.toUpperCase() ?? ''] ?? '');
    // Only the name of the sheet or the number of the page says nothing.
    if (inWords({ '&': '&' }).trim() === '') return [];
    return `${name.endsWith('Header') ? 'Header' : 'Footer'}: ${inWords(PRINTED).split('\n').map((part) => part.trim()).filter(Boolean).join(' | ')}`;
  }))];
}

/** A row that holds something. */
export interface SheetRow {
  /** As Excel counts them, from 1 on. */
  readonly number: number;
  /** Where its texts stand, from 0 on, in this order. */
  readonly columns: readonly number[];
  readonly texts: readonly string[];
}

/** An Excel file. Of its sheets only what is asked for is read. */
export class Workbook {
  /** A formula was saved without its result, so its cell is missing. Known of what was read so far. */
  hasMissingResults = false;
  private printed: readonly string[] = [];
  /** Where the cells of the sheet that is being read go, by their numbers, as far as they weren't written yet. */
  private links: SheetLinks = new Map();
  /** Whether a style puts something around texts, which hardly any does. */
  private readonly changesTexts: boolean;

  private constructor(
    private readonly archive: Archive,
    private readonly relations: ReadonlyMap<string, Relation>,
    private readonly sheets: ReadonlyArray<{ readonly name: string; readonly path: string }>,
    private readonly shared: readonly string[],
    private readonly styles: readonly (CellStyle | undefined)[],
    private readonly startsIn1904: boolean,
  ) {
    this.changesTexts = styles.some((style) => style?.kind === 'number' && style.text);
  }

  static async open(archive: Archive): Promise<Workbook> {
    const main = await mainPart(archive, 'xl/workbook.xml');
    const relations = await relationsOf(archive, main);
    const said = elementsIn(await archive.text(main), 'sheet', 'workbookPr');
    const listed = said.filter(({ name }) => name === 'sheet').map(({ tag }) => ({ name: attribute(tag, 'name') ?? 'Sheet', path: relations.get(relationId(tag))?.target }));
    const paths = partsInOrder(archive, listed.map((sheet) => sheet.path), /^xl\/worksheets\/sheet(\d+)\.xml$/i);
    if (paths.length === 0) throw new DamagedDocument('The file is damaged: its sheets are missing.');
    const sheets = paths.map((path, i) => ({
      name: listed.find((sheet) => sheet.path === path)?.name ?? listed[i]?.name ?? `Sheet ${i + 1}`,
      path,
    }));
    const partNamed = (type: string, usual: string): string => targetsOf(relations, type).find((path) => archive.has(path)) ?? usual;

    const shared: string[] = [];
    for await (const elements of elementsOf(archive.pieces(partNamed('sharedStrings', 'xl/sharedStrings.xml')), 'si')) {
      const texts = elements.map(cellText);
      archive.keeps(texts);
      // As they are, each would keep the whole piece it comes from in memory.
      for (const text of texts.join('\0').split('\0', texts.length)) shared.push(text);
    }
    const styles = cellStyles(await archive.text(partNamed('styles', 'xl/styles.xml')));
    return new Workbook(archive, relations, sheets, shared, styles, said.some(({ tag }) => /^(?:1|true|on)$/.test(attribute(tag, 'date1904') ?? '')));
  }

  names(): readonly string[] {
    return this.sheets.map((sheet) => sheet.name);
  }

  /** The rows of a sheet, piece by piece. Those that hold nothing are left out. */
  async *rows(sheet: number): AsyncGenerator<readonly SheetRow[]> {
    let last = 0;
    let read = 0;
    const path = this.sheets[sheet]?.path ?? '';
    this.printed = [];
    this.links = await this.linksOn(path);
    for await (const elements of elementsOf(this.archive.pieces(path), 'row', 'sheetData', 'headerFooter')) {
      read += elements.length;
      if (read > MOST_ROWS + 1) throw new DamagedDocument('The file is refused: a sheet in it has more rows than Excel allows.');
      const rows: SheetRow[] = [];
      for (const element of elements) {
        if (element.startsWith('<headerFooter')) {
          this.printed = printedLines(element);
          continue;
        }
        const row = this.row(element, last);
        last = row.number;
        if (row.texts.length > 0) rows.push(row);
      }
      yield rows;
    }
  }

  /** What else there is on a sheet once its rows are read: comments, text boxes, charts, and what is printed above and below. */
  async beside(sheet: number): Promise<readonly string[]> {
    const { archive } = this;
    const relations = await relationsOf(archive, this.sheets[sheet]?.path ?? '');
    // Those of empty cells.
    const lines = [...this.links.values()].map(({ cell, address }) => `Link on ${cell}: ${address}`);
    const threads = targetsOf(relations, 'threadedComment');
    const people = new Map<string, string>();
    if (threads.length > 0) {
      for (const path of targetsOf(this.relations, 'person')) {
        for (const { tag } of elementsIn(await archive.text(path), 'person')) people.set(attribute(tag, 'id') ?? '', attribute(tag, 'displayName') ?? '');
      }
    }
    /** For older versions of Excel, these stand among the notes too. */
    const inThreads = new Set<string>();
    for (const path of threads) {
      for (const { tag, text } of await remarksIn(archive, path, ['threadedComment'])) {
        const cell = attribute(tag, 'ref') ?? '';
        inThreads.add(cell);
        lines.push(remarkLine(`${attribute(tag, 'parentId') === undefined ? 'Comment' : 'Answer'} on ${cell}`, people.get(attribute(tag, 'personId') ?? ''), text));
      }
    }
    for (const path of targetsOf(relations, 'comments')) {
      const authors = elementsIn(await archive.text(path), 'author');
      for (const { tag, text } of await remarksIn(archive, path, ['comment'])) {
        const cell = attribute(tag, 'ref') ?? '';
        if (inThreads.has(cell)) continue;
        const author = authors[Number(attribute(tag, 'authorId'))]?.text.trim() ?? '';
        // Excel begins the text with the name.
        lines.push(remarkLine(`Note on ${cell}`, author, author !== '' && text.startsWith(`${author}:`) ? text.slice(author.length + 1).trim() : text));
      }
    }
    for (const path of targetsOf(relations, 'drawing')) {
      const shape = (blocks: readonly DocxBlock[]): readonly DocxBlock[] => (blocks.length === 0 ? [] : [{ kind: 'paragraph', text: `Text box: ${linesOf(blocks)}` }]);
      const beside = await relationsOf(archive, path);
      // What a chart shows is in the cells already.
      const { blocks } = await blocksIn(archive, path, beside, { drawn: await drawnIn(archive, beside, false), shape });
      lines.push(...blocks.map(blockText));
    }
    return [...lines, ...this.printed];
  }

  /** Where the cells of a sheet go. It says so behind its rows, so a sheet with links to somewhere else is unpacked twice. */
  private async linksOn(path: string): Promise<SheetLinks> {
    const { archive } = this;
    const links: SheetLinks = new Map();
    const targets = linksOf(await relationsOf(archive, path));
    if (targets.size === 0) return links;
    for (const { tag } of elementsIn(await linkList(archive.pieces(path)), 'hyperlink')) {
      const cell = attribute(tag, 'ref');
      const target = targets.get(relationId(tag));
      const address = target === undefined ? undefined : shownTarget(target, attribute(tag, 'location'));
      if (cell && address !== undefined) links.set(numberOfCell(Number(/\d+/.exec(cell)?.[0]), columnOf(cell) ?? 0), { cell, address });
    }
    return links;
  }

  private row(xml: string, before: number): SheetRow {
    const tagEnd = xml.indexOf('>');
    // Hardly any program writes its attributes in single quotes.
    const isPlain = !xml.includes("'");
    const inDouble = (tag: string): string => (isPlain ? tag : tag.replaceAll("'", '"'));
    const number = Number(shortAttribute(inDouble(xml.slice(0, tagEnd)), 'r')) || before + 1;
    const columns: number[] = [];
    const texts: string[] = [];
    let next = 0;
    let last = -1;
    for (let at = xml.indexOf('<c', tagEnd); at >= 0;) {
      const start = at + 2;
      const open = xml.indexOf('>', start);
      if (open < 0) break;
      const isEmpty = xml.charCodeAt(open - 1) === SLASH;
      const end = isEmpty ? open : xml.indexOf('</c>', open);
      if (end < 0) break;
      at = xml.indexOf('<c', end + 1);
      // Other tags can begin with the same letter.
      const after = xml.charCodeAt(start);
      if (after > BLANK && after !== SLASH && after !== TAG_END) continue;
      const attributes = inDouble(xml.slice(start, open));
      const column = columnOf(shortAttribute(attributes, 'r')) ?? next;
      next = column + 1;
      if (isEmpty || column >= MOST_COLUMNS || column <= last) continue;
      const inner = xml.slice(open + 1, end);
      const text = this.cell(attributes, inner);
      if (text === '') continue;
      let address: string | undefined;
      if (this.links.size > 0) {
        address = this.links.get(numberOfCell(number, column))?.address;
        this.links.delete(numberOfCell(number, column));
      }
      if (inner.startsWith('<f') && inner.includes('HYPERLINK(')) address ??= linkInFormula(inner);
      last = column;
      columns.push(column);
      texts.push(address === undefined ? text : withAddress(text, address));
    }
    return { number, columns, texts };
  }

  private cell(attributes: string, inner: string): string {
    const type = shortAttribute(attributes, 't');
    if (type === 'inlineStr') return this.textCell(attributes, cellText(inner));
    const saved = inner.lastIndexOf('</v>');
    if (saved < 0) {
      if (/<f[\s/>]/.test(inner)) this.hasMissingResults = true;
      return '';
    }
    const raw = decodeXmlEntities(inner.slice(inner.lastIndexOf('>', saved) + 1, saved).trim());
    if (raw === '') return inner.includes('<![') ? this.cell(attributes, withoutRawTexts(inner)) : '';
    if (type === 's') {
      const text = this.shared[Number.parseInt(raw, 10)];
      return text === undefined ? `[the text ${raw} of this cell is missing in the file]` : this.textCell(attributes, text);
    }
    if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
    if (type === 'str') return this.textCell(attributes, withItsSigns(raw));
    if (type !== '' && type !== 'n') return withItsSigns(raw);
    return shownNumber(raw, this.styleOf(attributes), this.startsIn1904);
  }

  private styleOf(attributes: string): CellStyle | undefined {
    return this.styles[Number(shortAttribute(attributes, 's') || '0')];
  }

  private textCell(attributes: string, text: string): string {
    return this.changesTexts ? shownText(text, this.styleOf(attributes)) : text;
  }
}

/** So many rows are kept as one text. */
const ROWS_TOGETHER = 256;
/** Characters that no XML text can have. */
const BETWEEN_CELLS = '\u0001';
const BETWEEN_ROWS = '\u0002';

/** The rows of a sheet to look at, with the empty ones in their places. They take little more memory than their texts. */
export class SheetRows {
  length = 0;
  /** For each column, how long its longest text is. */
  readonly longest: number[] = [];
  private readonly parts: string[] = [];
  private last: string[] = [];

  constructor(private readonly keeps?: Keeps) {}

  add(rows: readonly SheetRow[]): void {
    for (const { number, columns, texts } of rows) {
      while (this.length < Math.min(number, MOST_ROWS) - 1) this.put('');
      let line = '';
      let next = 0;
      for (const [i, column] of columns.entries()) {
        const text = (texts[i] ?? '').replace(/[\u0001\u0002]/g, '');
        line += BETWEEN_CELLS.repeat(column - next) + text;
        next = column;
        while (this.longest.length <= column) this.longest.push(4);
        this.longest[column] = Math.max(this.longest[column] ?? 0, text.length);
      }
      this.put(line);
    }
  }

  private put(line: string): void {
    this.keeps?.(line.length + 1);
    this.last.push(line);
    this.length += 1;
    if (this.last.length < ROWS_TOGETHER) return;
    this.parts.push(this.last.join(BETWEEN_ROWS));
    this.last = [];
  }

  /** The cells of the rows from `from` up to `to`. */
  slice(from: number, to: number): readonly (readonly string[])[] {
    const rows: string[] = [];
    for (let part = Math.floor(from / ROWS_TOGETHER); part * ROWS_TOGETHER < Math.min(to, this.length); part += 1) {
      const lines = this.parts[part]?.split(BETWEEN_ROWS) ?? this.last;
      const first = part * ROWS_TOGETHER;
      rows.push(...lines.slice(Math.max(0, from - first), to - first));
    }
    return rows.map((line) => (line === '' ? [] : line.split(BETWEEN_CELLS)));
  }
}

export interface ShownSheet {
  readonly name: string;
  readonly rows: SheetRows;
  /** Comments, text boxes and what else there is on it, once its rows are read. */
  readonly beside: readonly string[];
}

/** An Excel file to look at. Its rows can still be coming. */
export interface ParsedXlsxDocument extends ParsedDocument {
  readonly kind: 'xlsx';
  readonly sheets: readonly ShownSheet[];
  readonly hasMissingResults: boolean;
  /** Which sheet is still being read; missing once all are. */
  readonly reading?: number | undefined;
  /** Why the rest of it isn't here. */
  readonly problem?: string | undefined;
}

/** Reads the sheets one after the other. What there is so far comes out after each piece, always with the same rows. */
export async function* readXlsx(bytes: Uint8Array, options: ArchiveOptions = {}): AsyncGenerator<ParsedXlsxDocument> {
  const { keeps, signal } = options;
  const archive = await Archive.open(partsOf(bytes), options);
  const workbook = await Workbook.open(archive);
  const sheets = workbook.names().map((name) => ({ name, rows: new SheetRows(keeps), beside: [] as readonly string[] }));
  const soFar = (more: Pick<ParsedXlsxDocument, 'reading' | 'problem'>): ParsedXlsxDocument =>
    ({ kind: 'xlsx', sheets, hasMissingResults: workbook.hasMissingResults, isDamaged: archive.isDamaged, ...more });
  try {
    for (const [reading, sheet] of sheets.entries()) {
      for await (const some of workbook.rows(reading)) {
        sheet.rows.add(some);
        yield soFar({ reading });
      }
      sheet.beside = await workbook.beside(reading);
      archive.keeps(sheet.beside);
    }
  } catch (err) {
    signal?.throwIfAborted();
    yield soFar({ problem: err instanceof Error ? err.message : String(err) });
    return;
  }
  yield soFar({});
}

// --- PowerPoint ------------------------------------------------------------------------------------

/** What the slides of a kind have in common. */
interface Layout {
  readonly texts: readonly string[];
  readonly marks: PlaceMarks;
  /** The layout of the layout. */
  readonly master: string | undefined;
  readonly showsMaster: boolean;
}

const textsOfBlocks = (blocks: readonly DocxBlock[]): readonly string[] => blocks.map(blockText).filter(Boolean);
const showsMaster = (xml: string): boolean => !/^(?:0|false|off)$/.test(attribute(rootTag(xml), 'showMasterSp') ?? '');

class Slides {
  private readonly layouts = new Map<string, Layout>();
  private authors: ReadonlyMap<string, string> | undefined;

  constructor(private readonly archive: Archive, private readonly relations: ReadonlyMap<string, Relation>) {}

  async read(path: string, index: number): Promise<PptxSlide> {
    const { archive } = this;
    const relations = await relationsOf(archive, path);
    const [layoutPath] = targetsOf(relations, 'slideLayout');
    const layout = layoutPath === undefined ? undefined : await this.layout(layoutPath);
    const master = layout?.master === undefined ? undefined : await this.layout(layout.master);
    const marks = (place: Place): SlideMarks => marksFor(place, layout?.marks, master?.marks);
    const { blocks, xml } = await blocksIn(archive, path, relations, { marks });
    const paragraphs = [...textsOfBlocks(blocks)];
    // Where a picture goes is no title, unless there is nothing else.
    const [title] = paragraphs.splice(Math.max(0, paragraphs.findIndex((text) => !/^<\S+[.:/@]\S*>$/.test(text))), 1);
    const notes: string[] = [];
    // The page of notes also holds the number of the slide and the date. Not every program marks the notes as such.
    const shape = (all: readonly DocxBlock[], place: Place | undefined): readonly DocxBlock[] => (place?.type === 'sldNum' || place?.type === 'dt' ? [] : all);
    for (const target of targetsOf(relations, 'notesSlide')) notes.push(...textsOfBlocks((await blocksIn(archive, target, await relationsOf(archive, target), { shape })).blocks));
    const comments: string[] = [];
    for (const target of targetsOf(relations, 'comments')) {
      const authors = await this.authorNames();
      for (const { name, tag, text } of await remarksIn(archive, target, ['cm', 'reply'])) {
        comments.push(remarkLine(name === 'reply' ? 'Answer' : 'Comment', authors.get(attribute(tag, 'authorId') ?? ''), text));
      }
    }
    const background = !layout || !showsMaster(xml) ? [] : [...layout.texts, ...(layout.showsMaster ? master?.texts ?? [] : [])];
    return {
      index,
      ...(title === undefined ? {} : { title: title.trim() }),
      paragraphs,
      ...(notes.length > 0 ? { notes } : {}),
      ...(comments.length > 0 ? { comments } : {}),
      ...(background.length > 0 ? { background } : {}),
    };
  }

  private async authorNames(): Promise<ReadonlyMap<string, string>> {
    if (this.authors) return this.authors;
    const names = new Map<string, string>();
    for (const target of [...targetsOf(this.relations, 'commentAuthors'), ...targetsOf(this.relations, 'authors')]) {
      for (const { tag } of elementsIn(await this.archive.text(target), 'cmAuthor', 'author')) names.set(attribute(tag, 'id') ?? '', attribute(tag, 'name') ?? '');
    }
    this.authors = names;
    return names;
  }

  /** What a layout, or the master of one, shows on each slide. Its places for a title and the like only say what belongs there. */
  private async layout(path: string): Promise<Layout> {
    const known = this.layouts.get(path);
    if (known) return known;
    const shape = (blocks: readonly DocxBlock[], place: Place | undefined): readonly DocxBlock[] => (place === undefined ? blocks : []);
    const relations = await relationsOf(this.archive, path);
    const { blocks, xml } = await blocksIn(this.archive, path, relations, { shape });
    const layout = { texts: textsOfBlocks(blocks), marks: placeMarks(xml), master: targetsOf(relations, 'slideMaster')[0], showsMaster: showsMaster(xml) };
    this.layouts.set(path, layout);
    return layout;
  }
}

/** The slides in the order they are shown. */
export async function* pptxSlides(archive: Archive): AsyncGenerator<PptxSlide> {
  const main = await mainPart(archive, 'ppt/presentation.xml');
  const relations = await relationsOf(archive, main);
  const listed = elementsIn(await archive.text(main), 'sldId').map(({ tag }) => relations.get(relationId(tag))?.target);
  const paths = partsInOrder(archive, listed, /^ppt\/slides\/slide(\d+)\.xml$/i);
  if (paths.length === 0) throw new DamagedDocument('The file is damaged: its slides are missing.');
  const slides = new Slides(archive, relations);
  for (const [i, path] of paths.entries()) yield slides.read(path, i + 1);
}

export async function parsePptxDocument(bytes: Uint8Array, options: ArchiveOptions = {}): Promise<ParsedPptxDocument> {
  const archive = await Archive.open(partsOf(bytes), options);
  return { kind: 'pptx', slides: await allOf(pptxSlides(archive), archive), isDamaged: archive.isDamaged };
}
