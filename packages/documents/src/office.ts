/** What a Word, Excel or PowerPoint file says, without its looks. */
import { parseSafeZipArchive, type ArchiveOptions } from './archive.ts';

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
  readonly notes?: readonly DocxNote[] | undefined;
  readonly isCut?: boolean | undefined;
}

export interface ParsedXlsxSheet {
  readonly name: string;
  readonly rows: readonly (readonly string[])[];
  readonly isCut?: boolean | undefined;
}

export interface ParsedXlsxDocument {
  readonly kind: 'xlsx';
  readonly sheets: readonly ParsedXlsxSheet[];
  /** A formula was saved without its result, which leaves an empty string for its cell in `rows`. */
  readonly hasMissingResults?: boolean | undefined;
}

export interface ParsedPptxSlide {
  readonly index: number;
  readonly title: string;
  readonly paragraphs: readonly string[];
  /** The speaker's notes. */
  readonly notes?: readonly string[] | undefined;
}

export interface ParsedPptxDocument {
  readonly kind: 'pptx';
  readonly slides: readonly ParsedPptxSlide[];
}

export interface OfficeLimits {
  readonly archive?: ArchiveOptions | undefined;
  readonly maxBlocks?: number | undefined;
  readonly maxRows?: number | undefined;
  readonly maxColumns?: number | undefined;
  /** Over all sheets. */
  readonly maxCells?: number | undefined;
  /** Rows of a sheet that hold nothing stay in their places between the others. */
  readonly keepsEmptyRows?: boolean | undefined;
}

/** What Excel itself allows. Over all sheets, empty rows are kept up to this number. */
const MAX_SHEET_ROWS = 1_048_576;
const EMPTY_ROW: readonly string[] = [];

type Files = ReadonlyMap<string, Uint8Array>;

export function decodeXmlEntities(raw: string): string {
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

function readZipText(files: Files, path: string): string | null {
  const buf = files.get(path);
  if (!buf) return null;
  return new TextDecoder('utf-8', { fatal: false }).decode(buf);
}

function attribute(tag: string, name: string): string | undefined {
  const value = new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(tag)?.[1];
  return value === undefined ? undefined : decodeXmlEntities(value);
}

function extractXmlTagTexts(xmlFragment: string, tagNamePattern: string): string {
  const re = new RegExp(`<${tagNamePattern}\\b[^>]*>([\\s\\S]*?)</${tagNamePattern}>`, 'gi');
  const parts: string[] = [];
  for (const m of xmlFragment.matchAll(re)) {
    const raw = m[1] ?? '';
    const cleaned = decodeXmlEntities(raw.replace(/<[^>]+>/g, ''));
    if (cleaned) parts.push(cleaned);
  }
  return parts.join('');
}

/** The files a part of the document refers to, by the id it uses for them; those of the archive itself for ''. */
function relationsOf(files: Files, path: string): ReadonlyMap<string, { readonly type: string; readonly target: string }> {
  const at = path.lastIndexOf('/');
  const folder = path.slice(0, Math.max(at, 0));
  const xml = readZipText(files, `${folder ? `${folder}/` : ''}_rels/${path.slice(at + 1)}.rels`) ?? '';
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
function mainPart(files: Files, usual: string): string {
  const named = [...relationsOf(files, '').values()].find((relation) => relation.type === 'officeDocument')?.target;
  return named && files.has(named) ? named : usual;
}

/** The parts a file lists in the order they are shown, or else all of them by the number in their name. */
function partsInOrder(files: Files, listed: readonly (string | undefined)[], numbered: RegExp): readonly string[] {
  const known = listed.filter((path): path is string => path !== undefined && files.has(path));
  if (known.length > 0) return known;
  const numberOf = (path: string): number => Number.parseInt(numbered.exec(path)?.[1] ?? '0', 10);
  return [...files.keys()].filter((path) => numbered.test(path)).sort((a, b) => numberOf(a) - numberOf(b));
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

function docxNotes(files: Files, main: string): readonly DocxNote[] {
  const notes: DocxNote[] = [];
  const relations = [...relationsOf(files, main).values()];
  for (const kind of ['footnote', 'endnote', 'comment'] as const) {
    const path = relations.find((relation) => relation.type === `${kind}s`)?.target;
    const xml = path ? readZipText(files, path) ?? '' : '';
    for (const m of xml.matchAll(new RegExp(`(<w:${kind}\\s[^>]*>)([\\s\\S]*?)</w:${kind}>`, 'gi'))) {
      const tag = m[1] ?? '';
      // The line above the footnotes is stored as one of them.
      if (/separator|continuationNotice/i.test(attribute(tag, 'w:type') ?? '')) continue;
      const text = [...(m[2] ?? '').matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/gi)].map(([paragraph]) => docxText(paragraph)).filter(Boolean).join('\n');
      if (text) notes.push({ kind, id: attribute(tag, 'w:id') ?? '', author: attribute(tag, 'w:author'), text });
    }
  }
  return notes;
}

export async function parseDocxDocument(bytes: Uint8Array, limits: OfficeLimits = {}): Promise<ParsedDocxDocument> {
  const { maxBlocks = Infinity, maxRows = Infinity, maxColumns = Infinity } = limits;
  const files = await parseSafeZipArchive(bytes, limits.archive);
  const main = mainPart(files, 'word/document.xml');
  const docXml = readZipText(files, main);
  if (!docXml) {
    throw new Error('Invalid DOCX document: missing word/document.xml');
  }
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i.exec(docXml);
  // Text that was moved is also where it was moved to.
  const bodyXml = (bodyMatch ? (bodyMatch[1] ?? '') : docXml).replace(/<w:moveFrom\b[^>]*>[\s\S]*?<\/w:moveFrom>/gi, '');
  const blocks: DocxBlock[] = [];
  let isCut = false;

  // Match top-level paragraphs and tables in document order
  const tokenRe = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/gi;
  for (const match of bodyXml.matchAll(tokenRe)) {
    if (blocks.length >= maxBlocks) {
      isCut = true;
      break;
    }
    const chunk = match[0];
    if (chunk.toLowerCase().startsWith('<w:tbl')) {
      const rows: string[][] = [];
      for (const rowMatch of chunk.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/gi)) {
        if (rows.length >= maxRows) {
          isCut = true;
          break;
        }
        const cells: string[] = [];
        for (const cellMatch of (rowMatch[1] ?? '').matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/gi)) {
          if (cells.length >= maxColumns) break;
          const paragraphs = [...(cellMatch[1] ?? '').matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/gi)].map(([paragraph]) => docxText(paragraph));
          cells.push((paragraphs.length > 0 ? paragraphs.filter(Boolean).join('\n') : docxText(cellMatch[1] ?? '')).trim());
        }
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) {
        blocks.push({ kind: 'table', rows });
      }
    } else {
      const text = docxText(chunk);
      if (!text) continue;
      const headingMatch = /<w:pStyle\b[^>]*w:val="(?:Heading|Title)(\d)?"/i.exec(chunk);
      if (headingMatch) {
        const parsedLevel = headingMatch[1] ? Number.parseInt(headingMatch[1], 10) : 1;
        blocks.push({ kind: 'heading', level: Math.min(6, Math.max(1, parsedLevel)), text });
      } else {
        const list = /<w:numPr\b[^>]*>([\s\S]*?)<\/w:numPr>/i.exec(chunk)?.[1];
        const listLevel = list === undefined ? undefined : Number.parseInt(/<w:ilvl\b[^>]*w:val="(\d+)"/i.exec(list)?.[1] ?? '0', 10);
        blocks.push({ kind: 'paragraph', text, ...(listLevel !== undefined ? { listLevel } : {}) });
      }
    }
  }

  return { kind: 'docx', blocks, notes: docxNotes(files, main), ...(isCut ? { isCut } : {}) };
}

// --- Excel -----------------------------------------------------------------------------------------

function columnLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    const code = letters.toUpperCase().charCodeAt(i) - 64;
    if (code < 1 || code > 26) continue;
    idx = idx * 26 + code;
  }
  return Math.max(0, idx - 1);
}

/** Some programs write a prefix before each tag. */
function sheetXml(files: Files, path: string): string {
  return (readZipText(files, path) ?? '').replace(/<(\/?)x:/g, '<$1');
}

type DateStyle = 'date' | 'time' | 'both';

/** How each cell style shows a number, if it shows it as a date. */
function dateStyles(files: Files): readonly (DateStyle | undefined)[] {
  const xml = sheetXml(files, 'xl/styles.xml');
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
  return extractXmlTagTexts(xml.replace(/<rPh\b[^>]*?(?:\/>|>[\s\S]*?<\/rPh>)/gi, ''), 't');
}

export async function parseXlsxDocument(bytes: Uint8Array, limits: OfficeLimits = {}): Promise<ParsedXlsxDocument> {
  const { maxRows = Infinity, maxColumns = Infinity, maxCells = Infinity, keepsEmptyRows = false } = limits;
  const files = await parseSafeZipArchive(bytes, limits.archive);
  const sharedStrings: string[] = [];
  for (const siMatch of sheetXml(files, 'xl/sharedStrings.xml').matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/gi)) {
    sharedStrings.push(cellText(siMatch[1] ?? ''));
  }

  const main = mainPart(files, 'xl/workbook.xml');
  const workbookXml = sheetXml(files, main);
  const relations = relationsOf(files, main);
  const startsIn1904 = /<workbookPr\b[^>]*\sdate1904="(?:1|true)"/i.test(workbookXml);
  const styles = dateStyles(files);
  const listed = [...workbookXml.matchAll(/<sheet\s[^>]*>/gi)].map(([tag]) => ({
    name: attribute(tag, 'name') ?? 'Sheet',
    path: relations.get(attribute(tag, 'r:id') ?? '')?.target,
  }));
  const sheetPaths = partsInOrder(files, listed.map((sheet) => sheet.path), /^xl\/worksheets\/sheet(\d+)\.xml$/i);

  if (sheetPaths.length === 0) {
    throw new Error('Invalid XLSX workbook: no worksheets found');
  }

  const sheets: ParsedXlsxSheet[] = [];
  let cellCount = 0;
  let hasMissingResults = false;
  let emptyRowCount = 0;
  for (const [sIdx, sheetPath] of sheetPaths.entries()) {
    const rows: (readonly string[])[] = [];
    let isCut = false;
    for (const rowMatch of sheetXml(files, sheetPath).matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/gi)) {
      if (rows.length >= maxRows || cellCount >= maxCells) {
        isCut = true;
        break;
      }
      const rowCells: string[] = [];
      for (const cellMatch of (rowMatch[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi)) {
        const attrs = cellMatch[1] ?? '';
        const inner = cellMatch[2] ?? '';
        const refMatch = /\br="([A-Z]+)\d+"/i.exec(attrs);
        const typeMatch = /\bt="([^"]+)"/i.exec(attrs);
        const column = refMatch?.[1] ? columnLettersToIndex(refMatch[1]) : rowCells.length;
        if (column >= maxColumns) {
          isCut = true;
          continue;
        }
        const cellType = (typeMatch?.[1] ?? '').toLowerCase();
        const saved = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(inner)?.[1];
        const raw = decodeXmlEntities((saved ?? '').trim());
        const style = styles[Number(/\bs="(\d+)"/i.exec(attrs)?.[1] ?? '0')];
        let value = raw;
        if (cellType === 's') {
          const strIdx = Number.parseInt(raw, 10);
          value = Number.isFinite(strIdx) && strIdx >= 0 ? (sharedStrings[strIdx] ?? '') : '';
        } else if (cellType === 'inlinestr') {
          value = cellText(inner);
        } else if (cellType === 'b') {
          value = raw === '1' ? 'TRUE' : 'FALSE';
        } else if (style && raw !== '' && (cellType === '' || cellType === 'n')) {
          value = shownDate(Number(raw), style, startsIn1904);
        }
        if (saved === undefined && /<f\b/i.test(inner)) hasMissingResults = true;
        while (rowCells.length <= column) rowCells.push('');
        rowCells[column] = value;
        cellCount += 1;
      }
      if (!rowCells.some((c) => c.length > 0)) continue;
      const number = Number(/\br="(\d+)"/i.exec(rowMatch[1] ?? '')?.[1] ?? 0);
      while (keepsEmptyRows && rows.length < number - 1 && emptyRowCount < MAX_SHEET_ROWS) {
        rows.push(EMPTY_ROW);
        emptyRowCount += 1;
      }
      rows.push(rowCells);
    }
    const name = listed.find((sheet) => sheet.path === sheetPath)?.name ?? listed[sIdx]?.name;
    sheets.push({ name: name ?? `Sheet ${sIdx + 1}`, rows, ...(isCut ? { isCut } : {}) });
  }

  return { kind: 'xlsx', sheets, ...(hasMissingResults ? { hasMissingResults } : {}) };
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

export async function parsePptxDocument(bytes: Uint8Array, limits: OfficeLimits = {}): Promise<ParsedPptxDocument> {
  const files = await parseSafeZipArchive(bytes, limits.archive);
  const main = mainPart(files, 'ppt/presentation.xml');
  const relations = relationsOf(files, main);
  const listed = [...(readZipText(files, main) ?? '').matchAll(/<p:sldId\s[^>]*>/gi)]
    .map(([tag]) => relations.get(attribute(tag, 'r:id') ?? '')?.target);
  const slidePaths = partsInOrder(files, listed, /^ppt\/slides\/slide(\d+)\.xml$/i);

  if (slidePaths.length === 0) {
    throw new Error('Invalid PPTX presentation: no slides found');
  }

  const slides = slidePaths.map((path, i): ParsedPptxSlide => {
    const paragraphs = drawingParagraphs(readZipText(files, path) ?? '');
    const notesPath = [...relationsOf(files, path).values()].find((relation) => relation.type === 'notesSlide')?.target;
    const notesXml = notesPath ? readZipText(files, notesPath) ?? '' : '';
    // The page of notes also holds the slide's number and picture.
    const notes = [...notesXml.matchAll(/<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/gi)]
      .filter(([shape]) => /<p:ph\b[^>]*\stype="body"/i.test(shape))
      .flatMap(([shape]) => drawingParagraphs(shape));
    return {
      index: i + 1,
      title: paragraphs[0] ?? `Slide ${i + 1}`,
      paragraphs: paragraphs.length > 1 ? paragraphs.slice(1) : paragraphs,
      ...(notes.length > 0 ? { notes } : {}),
    };
  });

  return { kind: 'pptx', slides };
}
