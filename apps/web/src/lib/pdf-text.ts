/** The text of a PDF: its pages in order, with the lines as they stand on them. */
import { DocumentSafetyLimitError, MAX_DOCUMENT_BYTES } from '@goodvibes/documents';
import { PdfFile, PdfReader, PdfRef, PdfString, PdfWord, type PdfDict, type PdfValue } from './pdf-file.ts';
import { fontsOf, UNKNOWN_FONT, type PdfFont } from './pdf-fonts.ts';

const MAX_PAGES = 5_000;
/** A file that is too large still shows its beginning when that is at least this many pages. */
const MIN_PAGES_SHOWN = 200;
const MAX_CONTENT_REFS_PER_PAGE = 256;
const MAX_TOTAL_CHARS = 8 * 1024 * 1024;
const MAX_TOTAL_LINES = 50_000;
const MAX_FORMS = 50_000;
const MAX_FORM_DEPTH = 8;

export interface ParsedPdfPage {
  readonly pageNumber: number;
  readonly width: number;
  readonly height: number;
  readonly lines: readonly string[];
  /** The page has text, but the file does not say which letters it is made of. */
  readonly isUnreadable?: boolean | undefined;
}

export interface ParsedPdfDocument {
  readonly kind: 'pdf';
  readonly version: string;
  readonly pages: readonly ParsedPdfPage[];
  /** How many pages the file has when not all of them are in `pages`. */
  readonly pageCount?: number | undefined;
}

export async function parsePdfDocument(bytes: Uint8Array): Promise<ParsedPdfDocument> {
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw new Error('it is larger than 16 MB.');
  const file = await PdfFile.open(bytes);
  const found = pagesOf(file);
  if (found.length === 0) throw new Error('no page was found in it. It may be damaged.');
  const reader = new PageReader(file);
  const pages: ParsedPdfPage[] = [];
  try {
    for (const page of found.slice(0, MAX_PAGES)) pages.push({ pageNumber: pages.length + 1, ...await reader.read(page) });
  } catch (err) {
    if (!(err instanceof DocumentSafetyLimitError) || pages.length < MIN_PAGES_SHOWN) throw err;
  }
  return { kind: 'pdf', version: file.version, pages, ...(pages.length < found.length ? { pageCount: found.length } : {}) };
}

// --- Pages -----------------------------------------------------------------------------------------

interface PageSource {
  readonly page: PdfDict;
  readonly resources: PdfDict | undefined;
  readonly box: readonly PdfValue[] | undefined;
}

function pagesOf(file: PdfFile): readonly PageSource[] {
  const pages: PageSource[] = [];
  const seen = new Set<PdfDict>();
  // What a group of pages has in common stands at the group.
  const open: { readonly value: PdfValue | undefined; readonly resources?: PdfDict | undefined; readonly box?: readonly PdfValue[] | undefined }[] = [
    { value: file.root?.get('Pages') },
  ];
  for (let next = open.pop(); next; next = open.pop()) {
    const page = file.dict(next.value);
    if (!page || seen.has(page)) continue;
    seen.add(page);
    const resources = file.dict(page.get('Resources')) ?? next.resources;
    const box = file.list(page.get('MediaBox')) ?? next.box;
    const kids = file.list(page.get('Kids'));
    if (kids) for (const value of kids.toReversed()) open.push({ value, resources, box });
    else pages.push({ page, resources, box });
  }
  if (pages.length > 0) return pages;
  return file.ofType('Page').map((page) => ({ page, resources: file.dict(page.get('Resources')), box: file.list(page.get('MediaBox')) }));
}

// --- Places on a page ------------------------------------------------------------------------------

type Matrix = readonly [a: number, b: number, c: number, d: number, e: number, f: number];

const SAME: Matrix = [1, 0, 0, 1, 0, 0];

function times(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

const numberAt = (values: readonly PdfValue[], i: number): number => {
  const value = values[i];
  return typeof value === 'number' ? value : 0;
};
const matrixOf = (v: readonly PdfValue[]): Matrix => [numberAt(v, 0), numberAt(v, 1), numberAt(v, 2), numberAt(v, 3), numberAt(v, 4), numberAt(v, 5)];

// --- Lines -----------------------------------------------------------------------------------------

const isRightToLeft = (text: string): boolean => /^[\u0590-\u065f\u066a-\u06ef\u06fa-\u08ff]/.test(text);
const isLeftToRight = (text: string): boolean => /^[\p{L}\p{N}]/u.test(text) && !isRightToLeft(text);

/** Turns round each run of one kind of letters, with what stands between them. */
function turnRuns(glyphs: string[], isKind: (text: string) => boolean, isOther: (text: string) => boolean): string[] {
  const turned = [...glyphs];
  for (let from = 0; from < glyphs.length; from += 1) {
    if (!isKind(glyphs[from] ?? '')) continue;
    let to = from;
    for (let i = from; i < glyphs.length && !isOther(glyphs[i] ?? ''); i += 1) if (isKind(glyphs[i] ?? '')) to = i;
    for (let i = from; i <= to; i += 1) turned[i] = glyphs[from + to - i] ?? '';
    from = to;
  }
  return turned;
}

/** A page holds its letters from left to right; Hebrew and Arabic are read the other way. */
function inReadingOrder(glyphs: string[]): string {
  const right = glyphs.filter(isRightToLeft).length;
  if (right === 0) return glyphs.join('');
  if (right < glyphs.filter(isLeftToRight).length) return turnRuns(glyphs, isRightToLeft, isLeftToRight).join('');
  return turnRuns(glyphs.toReversed(), isLeftToRight, isRightToLeft).join('');
}

/** Many files hold no spaces: they show as gaps between the letters. */
function spaceFor(gap: number, size: number, isRough: boolean, before: string | undefined, after: string | undefined): readonly string[] {
  if (gap <= size * (isRough ? 0.3 : 0.15) || !after?.trim() || !before?.trim()) return [];
  return [gap > size * 2 ? '\t' : ' '];
}

/** Letters written in one go: where they begin on the page, which way they run, and how large they are there. */
interface Run {
  readonly x: number;
  readonly y: number;
  readonly dx: number;
  readonly dy: number;
  readonly size: number;
}

class PageLines {
  readonly lines: string[] = [];
  readable = 0;
  unreadable = 0;
  private glyphs: string[] = [];
  private isMixed = false;
  /** Some programs write the words of a line one after another from right to left. */
  private pieces: { readonly glyphs: string[]; readonly left: number; readonly reached: number }[] = [];
  /** Where the line begins, which way it runs, and from where to where its current piece goes. */
  private x = 0;
  private y = 0;
  private dx = 1;
  private dy = 0;
  private left = 0;
  private reached = 0;
  private size = 0;

  put(text: string | undefined, { x: startX, y: startY, dx, dy, size }: Run, offset: number, advance: number, isRough: boolean): void {
    const x = startX + dx * offset;
    const y = startY + dy * offset;
    if (this.glyphs.length > 0 || this.pieces.length > 0) {
      const along = (x - this.x) * this.dx + (y - this.y) * this.dy;
      const across = Math.abs((y - this.y) * this.dx - (x - this.x) * this.dy);
      const gap = along - this.reached;
      const isSameLine = dx * this.dx + dy * this.dy > 0.98 && across < 0.5 * Math.max(size, this.size);
      if (isSameLine && gap > -size) {
        // A mark without a width of its own is set over the letter it belongs to.
        if (advance !== 0) this.glyphs.push(...spaceFor(gap, size, isRough, this.glyphs.at(-1), text));
      } else if (isSameLine && this.isMixed && along + advance < this.left + size * 0.5) {
        this.pieces.push({ glyphs: this.glyphs, left: this.left, reached: this.reached });
        this.glyphs = [];
        this.left = along;
        this.reached = along;
      } else this.end();
    }
    if (this.glyphs.length === 0 && this.pieces.length === 0) {
      if (text !== undefined && !text.trim()) return;
      this.x = x;
      this.y = y;
      this.dx = dx;
      this.dy = dy;
      this.left = 0;
      this.reached = 0;
    }
    this.size = size;
    this.reached = Math.max(this.reached, (x - this.x) * this.dx + (y - this.y) * this.dy + advance);
    if (text === '') return;
    this.glyphs.push(text ?? '\ufffd');
    if (text === undefined) this.unreadable += 1;
    else if (text.trim()) this.readable += 1;
    if (text !== undefined && text >= '\u0590') this.isMixed = true;
  }

  end(): void {
    if (this.pieces.length > 0) {
      const pieces = [...this.pieces, { glyphs: this.glyphs, left: this.left, reached: this.reached }].sort((a, b) => a.left - b.left);
      this.pieces = [];
      this.glyphs = [];
      let reached = 0;
      for (const piece of pieces) {
        if (this.glyphs.length > 0) this.glyphs.push(...spaceFor(piece.left - reached, this.size, false, this.glyphs.at(-1), piece.glyphs[0]));
        for (const glyph of piece.glyphs) this.glyphs.push(glyph);
        reached = piece.reached;
      }
    }
    const line = (this.isMixed ? inReadingOrder(this.glyphs) : this.glyphs.join('')).trim();
    if (line) this.lines.push(line);
    this.glyphs = [];
    this.isMixed = false;
  }
}

function statedText(bytes: string): string {
  const label = bytes.startsWith('\xfe\xff') ? 'utf-16be' : bytes.startsWith('\xef\xbb\xbf') ? 'utf-8' : 'windows-1252';
  return new TextDecoder(label).decode(Uint8Array.from(bytes, (byte) => byte.charCodeAt(0))).replaceAll('\xad', '-');
}

// --- What a page draws -----------------------------------------------------------------------------

interface State {
  place: Matrix;
  font: PdfFont;
  size: number;
  letterSpace: number;
  wordSpace: number;
  stretch: number;
  leading: number;
}

class PageReader {
  private readonly font: ReturnType<typeof fontsOf>;
  private readonly known = new Map<string, PageLines>();
  private forms = 0;
  private lineCount = 0;
  private charCount = 0;

  constructor(private readonly file: PdfFile) {
    this.font = fontsOf(file);
  }

  async read({ page, resources, box }: PageSource): Promise<Omit<ParsedPdfPage, 'pageNumber'>> {
    const [left = 0, bottom = 0, right = 0, top = 0] = (box ?? []).map((value) => this.file.number(value) ?? 0);
    const size = { width: right - left || 612, height: top - bottom || 792 };
    const contents = page.get('Contents');
    const refs = (this.file.list(contents) ?? [contents]).filter((ref): ref is PdfRef => ref instanceof PdfRef);
    const ids = [...new Set(refs.map((ref) => ref.id))].slice(0, MAX_CONTENT_REFS_PER_PAGE);
    const streams = await Promise.all(ids.map((id) => this.file.stream(new PdfRef(id))));
    const text = streams.map((stream) => stream?.text ?? '').join('\n');
    const key = page.has('Resources') ? '' : ids.join(' ');
    const lines = this.known.get(key) ?? new PageLines();
    if (key) this.known.set(key, lines);
    if (lines.lines.length === 0) {
      await this.draw(text, resources, SAME, lines, 0);
      lines.end();
    }
    for (const line of lines.lines) this.count(line.length);
    const isUnreadable = lines.unreadable > lines.readable || (streams.includes(undefined) && lines.lines.length === 0);
    return { ...size, lines: isUnreadable ? [] : lines.lines, ...(isUnreadable ? { isUnreadable } : {}) };
  }

  private count(chars: number): void {
    this.lineCount += 1;
    this.charCount += chars;
    if (this.lineCount > MAX_TOTAL_LINES) throw new DocumentSafetyLimitError(`PDF total extracted line count exceeds safety limit (${MAX_TOTAL_LINES} lines)`);
    if (this.charCount > MAX_TOTAL_CHARS) throw new DocumentSafetyLimitError(`PDF total extracted text exceeds safety limit (${MAX_TOTAL_CHARS} chars)`);
  }

  private async draw(content: string, resources: PdfDict | undefined, start: Matrix, lines: PageLines, depth: number): Promise<void> {
    const reader = new PdfReader(content);
    const fonts = this.file.dict(resources?.get('Font'));
    const objects = this.file.dict(resources?.get('XObject'));
    let state: State = { place: start, font: UNKNOWN_FONT, size: 1, letterSpace: 0, wordSpace: 0, stretch: 1, leading: 0 };
    const saved: State[] = [];
    let line: Matrix = SAME;
    let at: Matrix = SAME;
    let last: { readonly bytes: string; readonly run: Run } | undefined;
    /** What the marked parts around the current letters say, for those that say it. The first letter gets it all. */
    const marks: ({ text: string } | undefined)[] = [];

    const move = (x: number, y: number): void => {
      line = times([1, 0, 0, 1, x, y], line);
      at = line;
    };
    const nextLine = (): void => {
      lines.end();
      move(0, -state.leading);
    };
    const show = (parts: readonly PdfValue[]): void => {
      const place = times(at, state.place);
      const bytes = parts.map((part) => (part instanceof PdfString ? part.bytes : '')).join('');
      const size = Math.hypot(place[2], place[3]) * Math.abs(state.size) || 1;
      // A negative size turns the letters round.
      const scale = (Math.hypot(place[0], place[1]) || 1) * (state.size < 0 ? -1 : 1);
      const run: Run = { x: place[4], y: place[5], dx: place[0] / scale, dy: place[1] / scale, size };
      // Some programs draw bold letters twice, a little apart.
      const isShadow = last?.bytes === bytes && bytes.trim() !== '' && Math.hypot(run.x - last.run.x, run.y - last.run.y) < size * 0.1;
      last = { bytes, run };
      let offset = 0;
      for (const part of parts) {
        if (typeof part === 'number') offset -= (part / 1000) * state.size * state.stretch;
        if (!(part instanceof PdfString)) continue;
        for (const glyph of state.font.read(part.bytes)) {
          const width = (glyph.width / 1000) * state.size * state.stretch;
          const stated = marks.at(-1);
          if (!isShadow) lines.put(stated ? stated.text : glyph.text, run, offset * scale, width * scale, state.font.isRough);
          if (stated) stated.text = '';
          offset += width + (state.letterSpace + (glyph.isSpaceCode ? state.wordSpace : 0)) * state.stretch;
        }
      }
      at = times([1, 0, 0, 1, offset, 0], at);
    };

    let values: PdfValue[] = [];
    for (let value = reader.next(); value !== undefined; value = reader.next()) {
      if (!(value instanceof PdfWord)) {
        values.push(value);
        continue;
      }
      const first = values[0];
      switch (value.word) {
        case 'q': saved.push({ ...state }); break;
        case 'Q': state = saved.pop() ?? state; break;
        case 'cm': state.place = times(matrixOf(values), state.place); break;
        case 'BT': line = SAME; at = SAME; break;
        case 'Tf':
          state.font = await this.font(fonts?.get(this.file.name(first) ?? ''));
          state.size = numberAt(values, 1) || 1;
          break;
        case 'Tc': state.letterSpace = numberAt(values, 0); break;
        case 'Tw': state.wordSpace = numberAt(values, 0); break;
        case 'Tz': state.stretch = numberAt(values, 0) / 100 || 1; break;
        case 'TL': state.leading = numberAt(values, 0); break;
        case 'Td': move(numberAt(values, 0), numberAt(values, 1)); break;
        case 'TD': state.leading = -numberAt(values, 1); move(numberAt(values, 0), numberAt(values, 1)); break;
        case 'Tm': line = matrixOf(values); at = line; break;
        case 'T*': nextLine(); break;
        case 'Tj': show(values); break;
        case 'TJ': show(this.file.list(first) ?? []); break;
        case "'": nextLine(); show(values); break;
        case '"':
          state.wordSpace = numberAt(values, 0);
          state.letterSpace = numberAt(values, 1);
          nextLine();
          show(values.slice(2));
          break;
        case 'BMC': marks.push(marks.at(-1)); break;
        case 'BDC': {
          const stated = this.file.resolve(this.file.dict(values[1])?.get('ActualText'));
          marks.push(stated instanceof PdfString ? { text: statedText(stated.bytes) } : marks.at(-1));
          break;
        }
        case 'EMC': marks.pop(); break;
        case 'BI': {
          // A picture in the middle of the text.
          while (reader.at < content.length) {
            const inner = reader.next();
            if (inner === undefined || (inner instanceof PdfWord && inner.word === 'ID')) break;
          }
          const end = /[\0\t\n\f\r ]EI(?![^\0\t\n\f\r ])/g;
          end.lastIndex = reader.at;
          reader.at = end.test(content) ? end.lastIndex : content.length;
          break;
        }
        case 'Do': {
          if (depth >= MAX_FORM_DEPTH) break;
          const form = objects?.get(this.file.name(first) ?? '');
          if (this.file.name(this.file.dict(form)?.get('Subtype')) !== 'Form') break;
          this.forms += 1;
          if (this.forms > MAX_FORMS) throw new DocumentSafetyLimitError('PDF draws too many parts (safety limit)');
          const stream = await this.file.stream(form);
          if (!stream) break;
          const matrix = this.file.list(stream.dict.get('Matrix'));
          await this.draw(stream.text, this.file.dict(stream.dict.get('Resources')) ?? resources, matrix ? times(matrixOf(matrix), state.place) : state.place, lines, depth + 1);
          break;
        }
      }
      values = [];
    }
  }
}
