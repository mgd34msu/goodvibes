/** The text of an Office file as Markdown, for a model that cannot open the file itself. */
import type { ArchiveOptions } from './archive.ts';
import {
  noteMark,
  parseDocxDocument,
  parsePptxDocument,
  parseXlsxDocument,
  type DocxBlock,
  type OfficeKind,
  type OfficeLimits,
} from './office.ts';

const MAX_OUTPUT_CHARS = 1024 * 1024;

/** All that tells what an Office file says. Pictures and fonts are not read. */
export const OFFICE_ARCHIVE: ArchiveOptions = {
  wants: (path) => /\.(?:xml|rels)$/i.test(path), maxEntries: 20_000, maxEntryBytes: 64 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024,
};

/** JavaScript has no text that is longer. */
const LONGEST_TEXT = 2 ** 29;

const LIMITS: OfficeLimits = {
  maxBlocks: 10_000,
  maxRows: 10_000,
  maxColumns: 512,
  maxCells: 200_000,
};

export function officeKindOf(name: string): OfficeKind | undefined {
  return (/\.(docx|xlsx|pptx)$/i.exec(name)?.[1]?.toLowerCase() as OfficeKind | undefined);
}

function table(rows: readonly (readonly string[])[]): string {
  const width = rows.reduce((most, row) => Math.max(most, row.length), 0);
  const line = (row: readonly string[]): string =>
    `| ${Array.from({ length: width }, (_, i) => (row[i] ?? '').replace(/\|/g, '\\|').replace(/\n/g, '<br>')).join(' | ')} |`;
  const [head, ...rest] = rows;
  return head ? [line(head), `|${' --- |'.repeat(width)}`, ...rest.map(line)].join('\n') : '';
}

function docxBlock(block: DocxBlock): string {
  if (block.kind === 'heading') return `${'#'.repeat(block.level)} ${block.text}`;
  if (block.kind === 'table') return table(block.rows);
  return block.listLevel === undefined ? block.text : `${'  '.repeat(block.listLevel)}- ${block.text}`;
}

async function sectionsOf(kind: OfficeKind, bytes: Uint8Array, limits: OfficeLimits): Promise<{ readonly sections: readonly string[]; readonly isCut: boolean; readonly remarks: readonly string[] }> {
  if (kind === 'docx') {
    const { blocks, notes = [], isCut } = await parseDocxDocument(bytes, limits);
    const said = notes.map((note) => `${noteMark(note.kind, note.id)}: ${note.author ? `${note.author}: ` : ''}${note.text}`);
    return { sections: [...blocks.map(docxBlock), ...said], isCut: isCut === true, remarks: [] };
  }
  if (kind === 'xlsx') {
    const { sheets, hasMissingResults } = await parseXlsxDocument(bytes, limits);
    return {
      sections: sheets.filter((sheet) => sheet.rows.length > 0).flatMap((sheet) => [`## ${sheet.name}`, table(sheet.rows)]),
      isCut: sheets.some((sheet) => sheet.isCut),
      remarks: hasMissingResults ? ['[An empty cell here can hold a formula: the file was saved without the results of some of its formulas.]'] : [],
    };
  }
  const { slides } = await parsePptxDocument(bytes, limits);
  const hasText = slides.some((slide) => slide.paragraphs.length > 0 || slide.notes);
  return {
    sections: !hasText ? [] : slides.flatMap((slide) => [
      `## Slide ${slide.index}${slide.paragraphs.length > 0 ? `: ${slide.title}` : ''}`,
      ...slide.paragraphs.filter((paragraph) => paragraph !== slide.title || slide.paragraphs.length > 1),
      ...(slide.notes ? [`Notes: ${slide.notes.join('\n')}`] : []),
    ]),
    isCut: false,
    remarks: [],
  };
}

/** Throws when the file is not what its name says, unpacks to more than there is room for, or holds no text. */
export async function officeText(kind: OfficeKind, bytes: Uint8Array, maxUnpackedBytes = LONGEST_TEXT): Promise<string> {
  const archive = { ...OFFICE_ARCHIVE, maxEntryBytes: Math.min(maxUnpackedBytes, LONGEST_TEXT), maxTotalBytes: maxUnpackedBytes };
  const { sections, isCut, remarks } = await sectionsOf(kind, bytes, { ...LIMITS, archive });
  const text = sections.join('\n\n').trimEnd();
  if (!text.trim()) throw new Error('There is no text in this file.');
  const isLong = text.length > MAX_OUTPUT_CHARS;
  return [
    // Without the first half of an emoji at the end.
    isLong ? text.slice(0, MAX_OUTPUT_CHARS).replace(/[\ud800-\udbff]$/, '') : text,
    ...remarks,
    ...(isCut || isLong ? ['[The file goes on. This is only the first part of its text.]'] : []),
  ].join('\n\n');
}
