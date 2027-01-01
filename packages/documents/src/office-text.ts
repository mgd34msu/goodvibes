/** The text of an Office file as Markdown, for a model that cannot open the file itself. It comes piece by piece. */
import { Archive, DamagedDocument, type ArchiveOptions, type FileParts } from './archive.ts';
import { blockText, type DocxBlock } from './docx-blocks.ts';
import { noteText, pptxSlides, WordFile, Workbook, type OfficeKind, type PptxSlide, type SheetRow } from './office.ts';

/** The first rows of a sheet say how wide its table is. */
const FIRST_ROWS = 1_000;
/** More empty cells than this in a row are counted instead of written. */
const MOST_EMPTY = 100;

export function officeKindOf(name: string): OfficeKind | undefined {
  return (/\.(docx|xlsx|pptx)$/i.exec(name)?.[1]?.toLowerCase() as OfficeKind | undefined);
}

/** `toLocaleString` takes too long for one in each row. */
const inThousands = (count: number): string => String(count).replace(/\B(?=(?:\d{3})+$)/g, ',');

const inTable = (text: string): string => (text.includes('|') || text.includes('\n') ? text.replaceAll('|', '\\|').replaceAll('\n', '<br>') : text);

const lineOf = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;

/** The lines of a table. A row that is a little narrower than the others is filled up. */
function linesOf(rows: readonly (readonly string[])[], width: number): string[] {
  return rows.map((row) => (row.length < width && width - row.length <= MOST_EMPTY ? lineOf([...row, ...Array<string>(width - row.length).fill('')]) : lineOf(row)));
}

const widthOf = (rows: readonly (readonly string[])[]): number => rows.reduce((most, row) => Math.max(most, row.length), 0);

function wholeTable(rows: readonly (readonly string[])[], width: number): string {
  const [head, ...rest] = linesOf(rows, width);
  return head === undefined ? '' : [head, `|${' --- |'.repeat(width)}`, ...rest].join('\n');
}

/** More rows of a table that has begun. */
const moreRows = (rows: readonly (readonly string[])[], width: number): string => linesOf(rows, width).map((line) => `\n${line}`).join('');

function cellsOf({ columns, texts }: SheetRow): readonly string[] {
  const cells: string[] = [];
  let next = 0;
  for (const [i, column] of columns.entries()) {
    const empty = column - next;
    if (empty > MOST_EMPTY) cells.push(`[${inThousands(empty)} empty cells]`);
    else for (let n = 0; n < empty; n += 1) cells.push('');
    cells.push(inTable(texts[i] ?? ''));
    next = column + 1;
  }
  return cells;
}

/** The table of a sheet whose rows come piece by piece. */
class SheetText {
  private first: (readonly string[])[] = [];
  private width: number | undefined;

  /** What there is to write now: nothing as long as the first rows are gathered. */
  add(rows: readonly SheetRow[]): string {
    const cells = rows.map(cellsOf);
    if (this.width !== undefined) return moreRows(cells, this.width);
    this.first.push(...cells);
    return this.first.length < FIRST_ROWS ? '' : this.begin();
  }

  end(): string {
    return this.width === undefined ? this.begin() : '';
  }

  private begin(): string {
    const { first } = this;
    this.first = [];
    this.width = widthOf(first);
    return wholeTable(first, this.width);
  }
}

const docxText = (block: DocxBlock): string => (block.kind === 'heading' ? `${'#'.repeat(block.level)} ` : '') + blockText(block);

/** Rising numbers, those in a row as "2-5". */
function rangesOf(numbers: readonly number[]): string {
  const ranges: Array<{ readonly from: number; to: number }> = [];
  for (const number of numbers) {
    const last = ranges.at(-1);
    if (last?.to === number - 1) last.to = number;
    else ranges.push({ from: number, to: number });
  }
  return ranges.map(({ from, to }) => (from === to ? String(from) : `${from}-${to}`)).join(', ');
}

/** So many characters at the end of a text have room for a remark on the whole of it. */
export const REMARK_CHARS = 2_000;

/**
 * What stands in brackets at the end of the text of a file, such as that the rest of it is damaged. Whoever is shown only a
 * part of the text has to know it too. `end`: the last `REMARK_CHARS` of the text.
 */
export const remarkAtEnd = (end: string): string | undefined => /\n\n\[([^\n]+)\]$/.exec(end)?.[1];

/** All that a file says. Throws when it is not what its name says or holds no text; when it is damaged further on, that stands at the end. */
export async function* officeTextPieces(kind: OfficeKind, file: FileParts, options: ArchiveOptions = {}): AsyncGenerator<string> {
  let hasBegun = false;
  /** Sections have an empty line between them. */
  const section = (text: string): string => {
    const before = hasBegun ? '\n\n' : '';
    hasBegun = true;
    return before + text;
  };
  let archive: Archive | undefined;
  /** What there is to say of the whole. */
  const remarks: string[] = [];
  let place = 'The file goes on';
  /** The first rows of a sheet that aren't written yet. */
  let gathered = (): string => '';
  try {
    archive = await Archive.open(file, options);
    if (kind === 'docx') {
      const word = await WordFile.open(archive);
      /** The first rows of a table say how wide it is. */
      let width = 0;
      for await (const block of word.blocks()) {
        if (block.kind !== 'table') {
          yield section(docxText(block));
          continue;
        }
        const rows = block.rows.map((row) => row.map(inTable));
        if (!block.goesOn) width = widthOf(rows);
        yield block.goesOn ? moreRows(rows, width) : section(wholeTable(rows, width));
      }
      for await (const note of word.notes()) yield section(noteText(note));
    } else if (kind === 'xlsx') {
      const workbook = await Workbook.open(archive);
      for (const [i, name] of workbook.names().entries()) {
        const table = new SheetText();
        let isNamed = false;
        const inSheet = (text: string): string => {
          const before = isNamed ? '' : `## ${name}\n\n`;
          isNamed = true;
          return section(before + text);
        };
        let isInTable = false;
        const next = (text: string): string => {
          if (text === '' || isInTable) return text;
          isInTable = true;
          return inSheet(text);
        };
        gathered = () => next(table.end());
        for await (const rows of workbook.rows(i)) {
          const last = rows.at(-1);
          if (!last) continue;
          yield next(table.add(rows));
          place = `The sheet "${name}" goes on after row ${inThousands(last.number)}`;
        }
        yield gathered();
        place = `There is more on the sheet "${name}" than its cells`;
        for (const line of await workbook.beside(i)) yield inSheet(line);
      }
      if (workbook.hasMissingResults) remarks.push('An empty cell here can hold a formula: the file was saved without the results of some of its formulas.');
    } else {
      const slides: PptxSlide[] = [];
      /** The slides that have each of these texts. */
      const behind = new Map<string, number[]>();
      for await (const slide of pptxSlides(archive)) {
        slides.push(slide);
        for (const text of new Set(slide.background)) {
          const on = behind.get(text);
          if (on) on.push(slide.index);
          else behind.set(text, [slide.index]);
        }
        // The numbers of slides that say nothing are no text.
        if (!hasBegun && slide.title === undefined && !slide.notes && !slide.comments) continue;
        for (const { index, title, paragraphs, notes, comments } of slides.splice(0)) {
          yield section(`## Slide ${index}${title === undefined ? '' : `: ${title}`}`);
          for (const paragraph of paragraphs) yield section(paragraph);
          if (notes) yield section(`Notes: ${notes.join('\n')}`);
          for (const comment of comments ?? []) yield section(comment);
        }
      }
      for (const [text, on] of behind) yield section(`On slide${on.length === 1 ? '' : 's'} ${rangesOf(on)}: ${text}`);
    }
  } catch (err) {
    yield gathered();
    if (!hasBegun) throw err;
    remarks.push(`${place}, but the rest can't be read. ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!hasBegun) throw new DamagedDocument(archive?.isDamaged ? 'The file is damaged, and there is no text left in it.' : 'There is no text in this file.');
  if (archive?.isDamaged) remarks.push('The file is damaged: some of its words, numbers or rows can be missing or wrong here.');
  if (remarks.length > 0) yield section(`[${remarks.join(' ')}]`);
}
