/**
 * The cells of a Jupyter notebook, and where the source of each stands in the file. An edit writes only that anew: every program saves
 * numbers, letters and lines in its own way, and what the edit isn't about stays as it was saved.
 */
import { withPlainBreaks, type NewText } from './edit-line-breaks.ts';

/** A value in an object or array, from its first sign to behind its last one. */
interface Part {
  /** Where the name before it begins, or the value itself in an array. */
  readonly from: number;
  readonly name: string | undefined;
  readonly start: number;
  readonly end: number;
}

/** What stands before the first line of a source, between two of them, and behind the last one. */
interface Layout {
  readonly open: string;
  readonly between: string | undefined;
  readonly close: string;
}

export interface NotebookCell {
  /** What the cell says, in one text. */
  readonly source: string;
}

interface CellInFile extends NotebookCell {
  readonly start: number;
  /** The first of what the cell holds. */
  readonly first: Part | undefined;
  readonly place: Part | undefined;
  /** The lines of a source that is saved as a list of them. */
  readonly lines: readonly Part[];
}

function afterSpace(text: string, from: number): number {
  let at = from;
  while (text.charCodeAt(at) <= 32) at += 1;
  return at;
}

function endOfString(text: string, start: number): number {
  for (let at = text.indexOf('"', start + 1); at >= 0; at = text.indexOf('"', at + 1)) {
    let first = at;
    while (text[first - 1] === '\\') first -= 1;
    if ((at - first) % 2 === 0) return at + 1;
  }
  return text.length;
}

function endOfValue(text: string, start: number): number {
  if (text[start] === '"') return endOfString(text, start);
  let depth = 0;
  const marks = text[start] === '{' || text[start] === '[' ? /["[\]{}]/g : /[\s,\]}]/g;
  marks.lastIndex = start;
  for (let mark = marks.exec(text); mark; mark = marks.exec(text)) {
    if (mark[0] === '"') marks.lastIndex = endOfString(text, mark.index);
    else if (mark[0] === '{' || mark[0] === '[') depth += 1;
    else if (depth === 0) return mark.index;
    else if (depth === 1) return mark.index + 1;
    else depth -= 1;
  }
  return text.length;
}

/** What an object or array holds that begins at `start`. The text has to be right, as nothing is checked here. */
function partsOf(text: string, start: number): readonly Part[] {
  const parts: Part[] = [];
  const hasNames = text[start] === '{';
  for (let at = afterSpace(text, start + 1); at < text.length && text[at] !== '}' && text[at] !== ']';) {
    const from = at;
    let name: string | undefined;
    if (hasNames) {
      const end = endOfString(text, at);
      name = String(JSON.parse(text.slice(at, end)));
      at = afterSpace(text, afterSpace(text, end) + 1);
    }
    const end = endOfValue(text, at);
    parts.push({ from, name, start: at, end });
    at = afterSpace(text, end);
    if (text[at] === ',') at = afterSpace(text, at + 1);
  }
  return parts;
}

/** Of several with one name, the last one counts. */
const partNamed = (parts: readonly Part[], name: string): Part | undefined => parts.findLast((part) => part.name === name);
const valueOf = (text: string, { start, end }: Part): unknown => JSON.parse(text.slice(start, end));
const linesOf = (source: string): string[] => (source === '' ? [] : source.split(/(?<=\n)/));

function cellAt(text: string, start: number): CellInFile {
  const parts = partsOf(text, start);
  const place = partNamed(parts, 'source');
  const value = place && valueOf(text, place);
  return {
    source: typeof value === 'string' ? value : Array.isArray(value) ? value.join('') : '',
    start,
    first: parts[0],
    place,
    lines: place && text[place.start] === '[' ? partsOf(text, place.start) : [],
  };
}

/** Whether é is written as \u00e9 in it, as some programs do. */
function hasEscapedLetters(text: string): boolean {
  if (/[^\0-\x7f]/.test(text)) return false;
  for (const [, slashes = ''] of text.matchAll(/(\\+)u(?!00[01])[\da-f]{4}/gi)) if (slashes.length % 2 === 1) return true;
  return false;
}

export class Notebook {
  readonly cells: readonly NotebookCell[];
  private readonly inFile: readonly CellInFile[];
  /** What stands between a name and its value. */
  private readonly colon: string;
  /** Whoever puts a space behind a colon puts one behind a comma. */
  private readonly space: string;

  /** `cells`: the list of them in the file. */
  constructor(private readonly text: string, cells: Part) {
    this.inFile = partsOf(text, cells.start).map(({ start }) => cellAt(text, start));
    this.cells = this.inFile;
    this.colon = text.slice(endOfString(text, cells.from), cells.start);
    this.space = this.colon.endsWith(' ') ? ' ' : '';
  }

  /** The line of the file, from 1, for a place in the source of a cell. That counts every line break as one sign. */
  lineInFile(index: number, at: number): number {
    const { lines = [], place, start = 0 } = this.inFile[index] ?? {};
    let behind = 0;
    const line = lines.find((one) => (behind += withPlainBreaks(String(valueOf(this.text, one))).length) > at) ?? lines.at(-1);
    const end = (line ?? place)?.start ?? start;
    let number = 1;
    for (let found = this.text.indexOf('\n'); found >= 0 && found < end; found = this.text.indexOf('\n', found + 1)) number += 1;
    return number;
  }

  /** The file with other sources in these cells. */
  with(sources: ReadonlyMap<NotebookCell, string>): string {
    const areEscaped = hasEscapedLetters(this.text);
    const written = (text: string): string => {
      const json = JSON.stringify(text);
      return areEscaped ? json.replace(/[^\0-\x7f]/g, (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`) : json;
    };
    const parts: string[] = [];
    let kept = 0;
    for (const cell of this.inFile) {
      const source = sources.get(cell);
      if (source === undefined) continue;
      const { start, end, text } = this.newText(cell, source, written);
      parts.push(this.text.slice(kept, start), text);
      kept = end;
    }
    return parts.join('') + this.text.slice(kept);
  }

  private newText(cell: CellInFile, source: string, written: (text: string) => string): NewText {
    const { place, start, first } = cell;
    if (place && this.text[place.start] === '"') return { ...place, text: written(source) };
    const lines = linesOf(source);
    let list = '[]';
    if (lines.length > 0) {
      const { open, between = `,${open || this.space}`, close } = this.layoutFor(cell);
      const before = new Map(cell.lines.map((line) => [valueOf(this.text, line), this.text.slice(line.start, line.end)]));
      list = `[${open}${lines.map((line) => before.get(line) ?? written(line)).join(between)}${close}]`;
    }
    if (place) return { ...place, text: list };
    const gap = first ? this.text.slice(start + 1, first.from) : '';
    return { start: start + 1, end: start + 1, text: `${gap}"source"${this.colon}${list}${first ? `,${gap ? '' : this.space}` : ''}` };
  }

  /** As the source of the cell is laid out, or else that of the others, or as Jupyter does it. */
  private layoutFor(cell: CellInFile): Layout {
    const own = this.layoutOf(cell);
    if (own?.between !== undefined) return own;
    const others = this.inFile.map((one) => this.layoutOf(one)).filter((one) => one !== undefined);
    const like = own ?? others[0];
    if (like) return { ...like, between: others.find(({ open, between }) => between !== undefined && open === like.open)?.between };
    const from = (cell.place ?? cell.first)?.from ?? cell.start;
    const [, lineBreak, indentation = ''] = /(\r?\n)([ \t]*)$/.exec(this.text.slice(Math.max(0, this.text.lastIndexOf('\n', from) - 1), from)) ?? [];
    if (lineBreak === undefined) return { open: '', between: undefined, close: '' };
    const [, step = ''] = /^\s*\{\r?\n([ \t]*)/.exec(this.text) ?? [];
    return { open: lineBreak + indentation + step, between: undefined, close: lineBreak + indentation };
  }

  private layoutOf({ place, lines }: CellInFile): Layout | undefined {
    const [first, second] = lines;
    const last = lines.at(-1);
    if (!place || !first || !last) return undefined;
    return {
      open: this.text.slice(place.start + 1, first.start),
      between: second && this.text.slice(first.end, second.start),
      close: this.text.slice(last.end, place.end - 1),
    };
  }
}

/** Undefined for a file that is none, or is damaged. Such a one is changed as a text. */
export function notebookIn(path: string, text: string): Notebook | undefined {
  if (!path.toLowerCase().endsWith('.ipynb')) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    const cells: unknown = parsed && typeof parsed === 'object' ? Reflect.get(parsed, 'cells') : undefined;
    if (!Array.isArray(cells) || !cells.every((cell) => cell && typeof cell === 'object' && !Array.isArray(cell))) return undefined;
  } catch {
    return undefined;
  }
  const place = partNamed(partsOf(text, afterSpace(text, 0)), 'cells');
  return place && new Notebook(text, place);
}
