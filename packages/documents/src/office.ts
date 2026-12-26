/** What a Word, Excel or PowerPoint file says, without its looks. Of a long one it comes piece by piece. */
import { Archive, DamagedDocument, elementsOf, holdsNothing, LONGEST_PART, partsOf } from './archive.ts';

export type OfficeKind = 'docx' | 'xlsx' | 'pptx';

export type DocxBlock =
  | { readonly kind: 'heading'; readonly level: number; readonly text: string }
  | { readonly kind: 'paragraph'; readonly text: string; readonly listLevel?: number | undefined }
  | { readonly kind: 'table'; readonly rows: readonly (readonly string[])[] };

export interface DocxNote {
  readonly kind: 'footnote' | 'endnote' | 'comment';
  readonly id: string;
  readonly author?: string | undefined;
  readonly text: string;
}

export interface ParsedDocxDocument {
  readonly kind: 'docx';
  readonly blocks: readonly DocxBlock[];
  readonly notes: readonly DocxNote[];
}

export interface PptxSlide {
  readonly index: number;
  readonly title: string;
  readonly paragraphs: readonly string[];
  /** The speaker's notes. */
  readonly notes?: readonly string[] | undefined;
}

export interface ParsedPptxDocument {
  readonly kind: 'pptx';
  readonly slides: readonly PptxSlide[];
}

export function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, ent: string) => {
    if (ent === 'amp') return '&';
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const cp = Number.parseInt(ent.slice(2), 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    if (ent.startsWith('#')) {
      const cp = Number.parseInt(ent.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    return '';
  });
}

function attribute(tag: string, name: string): string | undefined {
  const value = new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(tag)?.[1];
  return value === undefined ? undefined : decodeXmlEntities(value);
}

/** The files a part of the document refers to, by the id it uses for them; those of the archive itself for ''. */
async function relationsOf(archive: Archive, path: string): Promise<ReadonlyMap<string, { readonly type: string; readonly target: string }>> {
  const at = path.lastIndexOf('/');
  const folder = path.slice(0, Math.max(at, 0));
  const xml = await archive.text(`${folder ? `${folder}/` : ''}_rels/${path.slice(at + 1)}.rels`);
  const relations = new Map<string, { readonly type: string; readonly target: string }>();
  for (const [tag] of xml.matchAll(/<Relationship\s[^>]*>/gi)) {
    const id = attribute(tag, 'Id');
    const target = attribute(tag, 'Target');
    if (!id || !target || attribute(tag, 'TargetMode') === 'External') continue;
    const parts = target.startsWith('/') || !folder ? [] : folder.split('/');
    for (const part of target.split('/')) {
      if (part === '..') parts.pop();
      else if (part && part !== '.') parts.push(part);
    }
    relations.set(id, { type: attribute(tag, 'Type')?.split('/').at(-1) ?? '', target: parts.join('/') });
  }
  return relations;
}

/** The part everything else hangs from. Word on the web gives it another name. */
async function mainPart(archive: Archive, usual: string): Promise<string> {
  const named = [...(await relationsOf(archive, '')).values()].find((relation) => relation.type === 'officeDocument')?.target;
  return named && archive.has(named) ? named : usual;
}

/** The parts a file lists in the order they are shown, or else all of them by the number in their name. */
function partsInOrder(archive: Archive, listed: readonly (string | undefined)[], numbered: RegExp): readonly string[] {
  const known = new Set(listed.filter((path): path is string => path !== undefined && archive.has(path)));
  if (known.size > 0) return [...known];
  const numberOf = (path: string): number => Number.parseInt(numbered.exec(path)?.[1] ?? '0', 10);
  return archive.names().filter((path) => numbered.test(path)).sort((a, b) => numberOf(a) - numberOf(b));
}

// --- Word ------------------------------------------------------------------------------------------

/** The text of a paragraph. Japanese ones can hold, in `w:rt`, how a word is read, which Word shows only as a small aid. */
function docxText(xml: string): string {
  let text = '';
  for (const m of xml.matchAll(/<w:rt\b[^>]*?(?:\/>|>[\s\S]*?<\/w:rt>)|<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:(tab|br|cr|noBreakHyphen)\b[^>]*\/>|<w:(footnote|endnote|comment)Reference\b[^>]*>/gi)) {
    if (m[1] !== undefined) text += decodeXmlEntities(m[1]);
    else if (m[2]) text += m[2].toLowerCase() === 'tab' ? '\t' : m[2].toLowerCase() === 'nobreakhyphen' ? '-' : '\n';
    else if (m[3]) text += noteMark(m[3].toLowerCase(), attribute(m[0], 'w:id') ?? '');
  }
  return text.trim();
}

export function noteMark(kind: string, id: string): string {
  return `[^${kind === 'footnote' ? '' : `${kind}-`}${id}]`;
}

function docxTable(xml: string): readonly (readonly string[])[] {
  const rows: string[][] = [];
  for (const rowMatch of xml.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/gi)) {
    const cells: string[] = [];
    for (const cellMatch of (rowMatch[1] ?? '').matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/gi)) {
      const paragraphs = [...(cellMatch[1] ?? '').matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/gi)].map(([paragraph]) => docxText(paragraph));
      cells.push((paragraphs.length > 0 ? paragraphs.filter(Boolean).join('\n') : docxText(cellMatch[1] ?? '')).trim());
    }
    if (cells.length > 0) rows.push(cells);
  }
  return rows;
}

function docxBlock(element: string): DocxBlock | undefined {
  // Text that was moved is also where it was moved to.
  const xml = element.includes('<w:moveFrom') ? element.replace(/<w:moveFrom\b[^>]*>[\s\S]*?<\/w:moveFrom>/gi, '') : element;
  if (xml.startsWith('<w:tbl')) {
    const rows = docxTable(xml);
    return rows.length > 0 ? { kind: 'table', rows } : undefined;
  }
  const text = docxText(xml);
  if (!text) return undefined;
  const heading = /<w:pStyle\b[^>]*w:val="(?:Heading|Title)(\d)?"/i.exec(xml);
  if (heading) {
    const level = heading[1] ? Number.parseInt(heading[1], 10) : 1;
    return { kind: 'heading', level: Math.min(6, Math.max(1, level)), text };
  }
  const list = /<w:numPr\b[^>]*>([\s\S]*?)<\/w:numPr>/i.exec(xml)?.[1];
  const listLevel = list === undefined ? undefined : Number.parseInt(/<w:ilvl\b[^>]*w:val="(\d+)"/i.exec(list)?.[1] ?? '0', 10);
  return { kind: 'paragraph', text, ...(listLevel !== undefined ? { listLevel } : {}) };
}

/** The headings, paragraphs and tables of a document, in their order. */
export async function* docxBlocks(archive: Archive): AsyncGenerator<DocxBlock> {
  const main = await mainPart(archive, 'word/document.xml');
  if (!archive.has(main)) throw new DamagedDocument('The file is damaged: its text is missing.');
  let empty = 0;
  for await (const elements of elementsOf(archive.pieces(main), ['w:tbl', 'w:p'])) {
    for (const element of elements) {
      const block = docxBlock(element);
      empty = block ? 0 : empty + element.length;
      if (block) yield block;
    }
    if (empty > LONGEST_PART) throw holdsNothing();
  }
}

/** The footnotes, endnotes and comments of a document. */
export async function* docxNotes(archive: Archive): AsyncGenerator<DocxNote> {
  const relations = [...(await relationsOf(archive, await mainPart(archive, 'word/document.xml'))).values()];
  for (const kind of ['footnote', 'endnote', 'comment'] as const) {
    const path = relations.find((relation) => relation.type === `${kind}s`)?.target;
    if (path === undefined) continue;
    for await (const elements of elementsOf(archive.pieces(path), [`w:${kind}`])) {
      for (const element of elements) {
        const tag = element.slice(0, element.indexOf('>') + 1);
        // The line above the footnotes is stored as one of them.
        if (/separator|continuationNotice/i.test(attribute(tag, 'w:type') ?? '')) continue;
        const text = [...element.matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/gi)].map(([paragraph]) => docxText(paragraph)).filter(Boolean).join('\n');
        if (text) yield { kind, id: attribute(tag, 'w:id') ?? '', author: attribute(tag, 'w:author'), text };
      }
    }
  }
}

/** Told how many characters more stay in memory; throws when that is too much. */
export type Keeps = (chars: number) => void;
/** What a text takes besides its characters, about. */
const TEXT_ITSELF = 16;

function charsIn(value: unknown): number {
  if (typeof value === 'string') return value.length + TEXT_ITSELF;
  return typeof value === 'object' && value !== null ? Object.values(value).reduce<number>((sum, inner) => sum + charsIn(inner), TEXT_ITSELF) : 0;
}

async function allOf<T>(some: AsyncIterable<T>, keeps: Keeps | undefined): Promise<readonly T[]> {
  const all: T[] = [];
  for await (const one of some) {
    keeps?.(charsIn(one));
    all.push(one);
  }
  return all;
}

export async function parseDocxDocument(bytes: Uint8Array, keeps?: Keeps): Promise<ParsedDocxDocument> {
  const archive = await Archive.open(partsOf(bytes));
  return { kind: 'docx', blocks: await allOf(docxBlocks(archive), keeps), notes: await allOf(docxNotes(archive), keeps) };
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

type DateStyle = 'date' | 'time' | 'both';

/** Some programs write a prefix before each tag. */
async function sheetXml(archive: Archive, path: string): Promise<string> {
  const xml = await archive.text(path);
  const prefix = /<([\w.-]+):(?:workbook|styleSheet)[\s>]/.exec(xml)?.[1];
  return prefix === undefined ? xml : xml.replaceAll(`<${prefix}:`, '<').replaceAll(`</${prefix}:`, '</');
}

/** How each cell style shows a number, if it shows it as a date. */
function dateStyles(xml: string): readonly (DateStyle | undefined)[] {
  const formats = new Map<number, string>();
  for (const [tag] of xml.matchAll(/<numFmt\s[^>]*>/gi)) {
    formats.set(Number(attribute(tag, 'numFmtId')), attribute(tag, 'formatCode') ?? '');
  }
  const cellFormats = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/i.exec(xml)?.[1] ?? '';
  return [...cellFormats.matchAll(/<xf\b[^>]*>/gi)].map(([tag]) => {
    const id = Number(attribute(tag, 'numFmtId') ?? '0');
    const code = formats.get(id);
    if (code === undefined) {
      if (id >= 14 && id <= 17) return 'date';
      return id === 22 ? 'both' : (id >= 18 && id <= 21) || (id >= 45 && id <= 47) ? 'time' : undefined;
    }
    // Text in quotes, escapes, and colours or conditions in brackets are not the format itself.
    const plain = code.replace(/"[^"]*"|\\.|\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, '');
    const hasDate = /[yd]/i.test(plain);
    const hasTime = /[hs]/i.test(plain);
    return hasDate && hasTime ? 'both' : hasDate ? 'date' : hasTime ? 'time' : undefined;
  });
}

function shownDate(serial: number, style: DateStyle, startsIn1904: boolean): string {
  // Excel counts 29 February 1900, which did not exist.
  const days = startsIn1904 ? serial + 1462 : serial < 60 ? serial + 1 : serial;
  const at = new Date(Date.UTC(1899, 11, 30) + Math.round(days * 86_400) * 1000);
  if (Number.isNaN(at.getTime())) return String(serial);
  const [day, clock] = at.toISOString().split('T');
  const time = clock?.slice(0, 8) ?? '';
  if (style === 'time') return time;
  return style === 'both' ? `${day} ${time}` : day ?? '';
}

/** The text of a cell. Japanese ones can hold, in `rPh`, how it is read, which Excel shows only as a small aid. */
function cellText(xml: string): string {
  const shown = xml.includes('<rPh') ? xml.replace(/<rPh\b[^>]*?(?:\/>|>[\s\S]*?<\/rPh>)/g, '') : xml;
  let text = '';
  for (let at = shown.indexOf('<t'); at >= 0; at = shown.indexOf('<t', at + 2)) {
    const after = shown.charCodeAt(at + 2);
    if (after > BLANK && after !== TAG_END) continue;
    const open = shown.indexOf('>', at);
    const end = shown.indexOf('<', open);
    if (open > 0 && end > 0 && shown.charCodeAt(open - 1) !== SLASH) text += decodeXmlEntities(shown.slice(open + 1, end));
  }
  return text;
}

/** A short value from the attributes of a tag. There are millions of them in a large sheet, which patterns are too slow for. */
function shortAttribute(attributes: string, name: string): string {
  const sign = `${name}="`;
  let at = attributes.indexOf(sign);
  while (at > 0 && attributes.charCodeAt(at - 1) > 32) at = attributes.indexOf(sign, at + 1);
  return at <= 0 ? '' : attributes.slice(at + sign.length, attributes.indexOf('"', at + sign.length));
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

  private constructor(
    private readonly archive: Archive,
    private readonly sheets: ReadonlyArray<{ readonly name: string; readonly path: string }>,
    private readonly shared: readonly string[],
    private readonly styles: readonly (DateStyle | undefined)[],
    private readonly startsIn1904: boolean,
  ) {}

  /** `keeps` is told of the texts that all sheets share. */
  static async open(archive: Archive, keeps?: Keeps): Promise<Workbook> {
    const main = await mainPart(archive, 'xl/workbook.xml');
    const xml = await sheetXml(archive, main);
    const relations = await relationsOf(archive, main);
    const listed = [...xml.matchAll(/<sheet\s[^>]*>/gi)].map(([tag]) => ({
      name: attribute(tag, 'name') ?? 'Sheet',
      path: relations.get(attribute(tag, 'r:id') ?? '')?.target,
    }));
    const paths = partsInOrder(archive, listed.map((sheet) => sheet.path), /^xl\/worksheets\/sheet(\d+)\.xml$/i);
    if (paths.length === 0) throw new DamagedDocument('The file is damaged: its sheets are missing.');
    const sheets = paths.map((path, i) => ({
      name: listed.find((sheet) => sheet.path === path)?.name ?? listed[i]?.name ?? `Sheet ${i + 1}`,
      path,
    }));

    const shared: string[] = [];
    for await (const elements of elementsOf(archive.pieces('xl/sharedStrings.xml'), ['si'])) {
      const texts = elements.map(cellText);
      keeps?.(charsIn(texts));
      // As they are, each would keep the whole piece it comes from in memory.
      for (const text of texts.join('\0').split('\0', texts.length)) shared.push(text);
    }
    return new Workbook(archive, sheets, shared, dateStyles(await sheetXml(archive, 'xl/styles.xml')), /<workbookPr\b[^>]*\sdate1904="(?:1|true)"/i.test(xml));
  }

  names(): readonly string[] {
    return this.sheets.map((sheet) => sheet.name);
  }

  /** The rows of a sheet, piece by piece. Those that hold nothing are left out. */
  async *rows(sheet: number): AsyncGenerator<readonly SheetRow[]> {
    let last = 0;
    let read = 0;
    for await (const elements of elementsOf(this.archive.pieces(this.sheets[sheet]?.path ?? ''), ['row'], 'sheetData')) {
      read += elements.length;
      if (read > MOST_ROWS) throw new DamagedDocument('The file is refused: a sheet in it has more rows than Excel allows.');
      const rows: SheetRow[] = [];
      for (const element of elements) {
        const row = this.row(element, last);
        last = row.number;
        if (row.texts.length > 0) rows.push(row);
      }
      yield rows;
    }
  }

  private row(xml: string, before: number): SheetRow {
    const tagEnd = xml.indexOf('>');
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
      const attributes = xml.slice(start, open);
      const column = columnOf(shortAttribute(attributes, 'r')) ?? next;
      next = column + 1;
      if (isEmpty || column >= MOST_COLUMNS || column <= last) continue;
      const text = this.cell(attributes, xml.slice(open + 1, end));
      if (text === '') continue;
      last = column;
      columns.push(column);
      texts.push(text);
    }
    return { number: Number(shortAttribute(xml.slice(0, tagEnd), 'r')) || before + 1, columns, texts };
  }

  private cell(attributes: string, inner: string): string {
    const type = shortAttribute(attributes, 't');
    if (type === 'inlineStr') return cellText(inner);
    const saved = inner.lastIndexOf('</v>');
    if (saved < 0) {
      if (/<f[\s/>]/.test(inner)) this.hasMissingResults = true;
      return '';
    }
    const raw = decodeXmlEntities(inner.slice(inner.lastIndexOf('>', saved) + 1, saved).trim());
    if (type === 's') return this.shared[Number.parseInt(raw, 10)] ?? '';
    if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
    if (raw === '' || (type !== '' && type !== 'n')) return raw;
    const style = this.styles[Number(shortAttribute(attributes, 's') || '0')];
    const serial = Number(raw);
    return style && Number.isFinite(serial) ? shownDate(serial, style, this.startsIn1904) : raw;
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
}

/** An Excel file to look at. Its rows can still be coming. */
export interface ParsedXlsxDocument {
  readonly kind: 'xlsx';
  readonly sheets: readonly ShownSheet[];
  readonly hasMissingResults: boolean;
  /** Which sheet is still being read; missing once all are. */
  readonly reading?: number | undefined;
  /** Why the rest of it isn't here. */
  readonly problem?: string | undefined;
}

/** Reads the sheets one after the other. What there is so far comes out after each piece, always with the same rows. */
export async function* readXlsx(bytes: Uint8Array, keeps?: Keeps): AsyncGenerator<ParsedXlsxDocument> {
  const workbook = await Workbook.open(await Archive.open(partsOf(bytes)), keeps);
  const sheets = workbook.names().map((name) => ({ name, rows: new SheetRows(keeps) }));
  const soFar = (more: Pick<ParsedXlsxDocument, 'reading' | 'problem'>): ParsedXlsxDocument =>
    ({ kind: 'xlsx', sheets, hasMissingResults: workbook.hasMissingResults, ...more });
  try {
    for (const [reading, { rows }] of sheets.entries()) {
      for await (const some of workbook.rows(reading)) {
        rows.add(some);
        yield soFar({ reading });
      }
    }
  } catch (err) {
    yield soFar({ problem: err instanceof Error ? err.message : String(err) });
    return;
  }
  yield soFar({});
}

// --- PowerPoint ------------------------------------------------------------------------------------

function drawingText(xml: string): string {
  let text = '';
  for (const m of xml.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>|<a:br\b[^>]*>/gi)) {
    text += m[1] === undefined ? '\n' : decodeXmlEntities(m[1]);
  }
  return text.trim();
}

function drawingParagraphs(xml: string): readonly string[] {
  return [...xml.matchAll(/<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>|<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gi)].flatMap((m) => {
    if (m[1] === undefined) return drawingText(m[2] ?? '') || [];
    const cells = [...m[1].matchAll(/<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/gi)].map((cell) => drawingParagraphs(cell[1] ?? '').join(' '));
    return cells.some(Boolean) ? cells.join(' | ') : [];
  });
}

/** The slides in the order they are shown. */
export async function* pptxSlides(archive: Archive): AsyncGenerator<PptxSlide> {
  const main = await mainPart(archive, 'ppt/presentation.xml');
  const relations = await relationsOf(archive, main);
  const listed = [...(await archive.text(main)).matchAll(/<p:sldId\s[^>]*>/gi)]
    .map(([tag]) => relations.get(attribute(tag, 'r:id') ?? '')?.target);
  const paths = partsInOrder(archive, listed, /^ppt\/slides\/slide(\d+)\.xml$/i);
  if (paths.length === 0) throw new DamagedDocument('The file is damaged: its slides are missing.');
  for (const [i, path] of paths.entries()) {
    const paragraphs = drawingParagraphs(await archive.text(path));
    const notesPath = [...(await relationsOf(archive, path)).values()].find((relation) => relation.type === 'notesSlide')?.target;
    const notesXml = notesPath === undefined ? '' : await archive.text(notesPath);
    // The page of notes also holds the slide's number and picture.
    const notes = [...notesXml.matchAll(/<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/gi)]
      .filter(([shape]) => /<p:ph\b[^>]*\stype="body"/i.test(shape))
      .flatMap(([shape]) => drawingParagraphs(shape));
    yield {
      index: i + 1,
      title: paragraphs[0] ?? `Slide ${i + 1}`,
      paragraphs: paragraphs.length > 1 ? paragraphs.slice(1) : paragraphs,
      ...(notes.length > 0 ? { notes } : {}),
    };
  }
}

export async function parsePptxDocument(bytes: Uint8Array, keeps?: Keeps): Promise<ParsedPptxDocument> {
  return { kind: 'pptx', slides: await allOf(pptxSlides(await Archive.open(partsOf(bytes))), keeps) };
}
