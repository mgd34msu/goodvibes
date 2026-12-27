import { createHash } from 'node:crypto';
import { codeFence, codeOf, cutAt, endsCode, mayEndCode, type CodeFence } from '@goodvibes/contracts';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import type { FoldedCode, FullTable } from './cell-grid.ts';
import {
  coloursOf,
  isLongReplyCode,
  onceMade,
  paintReplyCodeEnd,
  paintReplyCodeLines,
  paintReplyCodeStart,
  pieceRoles,
  replyCodeId,
  replyDigits,
  REPLY_CODE_LINES,
  type CodeLook,
  type ReplyCodeRow,
} from './code-rows.ts';
import { formatMarkdownInline, isTableRow, isTableSeparator, renderMarkdownTable, type MarkdownRow } from './markdown-table.ts';
import {
  codeLabel,
  codeLook,
  formatMarkdownProseLine,
  getCodeWidth,
  getTableWidth,
  getTerminalWidth,
  renderMarkdownRows,
  type RenderMarkdownOptions,
} from './renderer.ts';
import { RowGroup } from './row-group.ts';
import { MAX_HIGHLIGHT_INPUT_CHARS } from './syntax-highlighter.ts';
import { PIECE_CHARS, PIECE_LINES, pieceGroup, rowsOfLine, TextCutter, type TextPiece } from './text-pieces.ts';
import type { TuiThemePalette } from './themes.ts';
import { markdownToTranscriptRow, type DrawnRow } from './wrap-cache.ts';

/** How long Markdown is drawn. */
export interface LongLook {
  /** The columns of a row of the transcript. */
  readonly cols: number;
  /** The columns that Markdown may fill. */
  readonly columns: number;
  readonly theme: TuiThemePalette;
  /** The theme's and terminal's colours as text. */
  readonly themeKey: string;
  readonly options: RenderMarkdownOptions & { readonly isCodeOpen: (id: string) => boolean };
}

/** What the parts of one text have in common. */
interface Page {
  readonly look: LongLook;
  readonly code: CodeLook;
  /** All of the text, as far as it has come. */
  readonly read: () => string;
}

/** The unfinished last line. */
interface LastLine {
  readonly from: number;
  readonly end: number;
}

/** As much of long code shows while the rest of it is put away, when its lines are very long. */
const START_CHARS = 8_192;
const MAX_DIAGRAM_LINES = 2_000;
const MAX_DIAGRAM_CHARS = 65_536;
/** A longer line than this is not taken for a row of a table. */
const MAX_TABLE_ROW_CHARS = 65_536;
/** The line under a table's header is one of the first. */
const MAX_HEADER_LINES = 5;

const oneBreak = (text: string): string => (text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text);
const cleanCode = (text: string): string[] => stripAllAnsi(text).split('\n');

/** Markdown as it reads without the marks that are drawn as a style. */
const withoutMarks = (text: string): string => text.replace(/\*\*|`/g, '');

/** What a line outside of code begins as. */
function lineKind(text: string, from: number, end: number): 'row' | 'picture' | 'prose' {
  let start = from;
  while (start < end && (text.charCodeAt(start) === 0x20 || text.charCodeAt(start) === 0x09)) start += 1;
  const mark = start < end ? text.charCodeAt(start) : 0;
  if (mark === 0x7c && end - from <= MAX_TABLE_ROW_CHARS) return 'row';
  // It stands as one long line, and its name is all that shows of it.
  if (mark === 0x21 && end - from > PIECE_CHARS && /^!\[[^\]]*\]\(data:image\//.test(text.slice(start, start + 2_000))) return 'picture';
  return 'prose';
}

const isBlank = (row: MarkdownRow): boolean => !row.code && !row.table && !stripAllAnsi(row.text).trim();
const placeRows = (rows: readonly MarkdownRow[], cols: number): DrawnRow[] => rows.map((row) => markdownToTranscriptRow(row, cols));
const placeCode = (rows: readonly ReplyCodeRow[], cols: number): DrawnRow[] => placeRows(rows.map((code) => ({ text: '', code })), cols);

/** Code in a reply, line by line. Once it is long, only its beginning shows until all of it is asked for. */
class LongCode {
  isPlaced = false;
  private isOver = false;
  private readonly cutter: TextCutter;
  private to: number;
  private startTo = -1;
  /** The beginning ends in the middle of a line. */
  private isCut = false;
  private id = '';
  private readonly start = onceMade(() => this.makeStart());
  private readonly whole = onceMade(() => this.clean(this.from, this.to).join('\n'));
  private opened: { readonly digits: number; readonly groups: RowGroup[] } = { digits: 0, groups: [] };
  private last: { readonly state: string; readonly group: RowGroup } | undefined;

  constructor(
    private readonly page: Page,
    private readonly key: string,
    readonly fence: CodeFence,
    readonly lang: string,
    /** The line that begins it. */
    readonly openedAt: number,
    private readonly from: number,
  ) {
    this.to = from;
    // A mark, three spaces and the numbers stand left of it.
    this.cutter = new TextCutter(Math.max(2, getCodeWidth(page.look.columns) - 7));
  }

  private clean(from: number, to: number): string[] {
    return cleanCode(codeOf(this.page.read().slice(from, to), this.fence));
  }

  add(text: string, from: number, end: number, isWhole = true): void {
    this.cutter.add(text, from, end, isWhole);
    this.to = end;
    if (this.startTo >= 0) return;
    if (end - this.from > START_CHARS) {
      this.startTo = cutAt(text, this.from + START_CHARS);
      this.isCut = true;
    } else if (isWhole && this.cutter.lines === REPLY_CODE_LINES) {
      this.startTo = end;
    }
  }

  get lines(): number {
    return this.cutter.lines;
  }

  /** Where it ends, and how many rows it probably takes. */
  get size(): { readonly end: number; readonly rows: number } {
    return { end: this.to, rows: this.lines };
  }

  get isLong(): boolean {
    const chars = this.to - this.from;
    // A diagram is drawn as a whole.
    if (this.lang === 'mermaid') return this.lines > MAX_DIAGRAM_LINES || chars > MAX_DIAGRAM_CHARS;
    return isLongReplyCode(this.lines) || chars > PIECE_CHARS;
  }

  finish(): void {
    this.isOver = true;
    this.cutter.close();
  }

  isShownAs(isOpen: (id: string) => boolean): boolean {
    return this.last === undefined || this.last.state.startsWith(`${isOpen(this.id)}:`);
  }

  rows(isOpen: (id: string) => boolean, line: LastLine | undefined): RowGroup[] {
    this.id ||= replyCodeId(this.clean(this.from, this.startTo).join('\n'));
    const open = isOpen(this.id);
    const lines = this.lines + (line ? 1 : 0);
    const state = `${open}:${lines}:${this.to}`;
    if (this.last?.state !== state) this.last = { state, group: this.makeLast(open, lines) };
    return open ? [...this.pieces(lines, line), this.last.group] : [this.start(), this.last.group];
  }

  private makeStart(): RowGroup {
    const { page: { look, code, read }, from, startTo } = this;
    return new RowGroup({
      cols: look.cols,
      estimate: REPLY_CODE_LINES,
      draw: () => placeCode(paintReplyCodeStart(this.clean(from, startTo).join('\n'), this.lang, getCodeWidth(look.columns), code), look.cols),
      text: () => read().slice(from, startTo),
      key: `${this.key}:start`,
      version: coloursOf(code),
    });
  }

  private makeLast(open: boolean, lines: number): RowGroup {
    const { page: { look, code, read }, fence, from, to, startTo, isCut } = this;
    const folds: FoldedCode = { id: this.id, open, get code() { return codeOf(oneBreak(read().slice(from, to)), fence); } };
    return new RowGroup({
      cols: look.cols,
      estimate: 1,
      draw: () => placeCode([paintReplyCodeEnd(folds, lines, isCut ? to - startTo : 0, getCodeWidth(look.columns), code)], look.cols),
      // What is put away counts as one match, and is opened for it.
      text: () => (open ? '' : read().slice(startTo, to).replaceAll('\n', ' ')),
      key: `${this.key}:end`,
      folds,
    });
  }

  private pieces(lines: number, line: LastLine | undefined): RowGroup[] {
    const digits = replyDigits(lines);
    if (this.opened.digits !== digits) this.opened = { digits, groups: [] };
    const { groups } = this.opened;
    while (groups.length < this.cutter.pieces.length) groups.push(this.piece(this.cutter.pieces[groups.length]!, digits));
    const rest = this.cutter.rest(line?.from, line?.end);
    return rest ? [...groups, this.piece(rest, digits)] : groups;
  }

  private piece(piece: TextPiece, digits: number): RowGroup {
    const { page: { look, code, read }, lang } = this;
    return pieceGroup(read, piece, {
      key: `${this.key}:open`,
      cols: look.cols,
      version: () => `${this.isOver}:${code.highlighter?.generation}`,
      draw: (text) => {
        const coloured = this.isOver && this.to - this.from <= MAX_HIGHLIGHT_INPUT_CHARS ? code : { ...code, highlighter: undefined };
        const goesOn = piece.join !== undefined;
        const roles = pieceRoles(this.whole, cleanCode(goesOn ? text : codeOf(text, this.fence)), piece, lang, coloured);
        const place = { first: piece.line + 1, digits, lang, goesOn };
        return placeCode(paintReplyCodeLines(roles, place, getCodeWidth(look.columns), code), look.cols);
      },
    });
  }
}

/** A table row by row. A long one is drawn in parts, each under the header. */
class LongTable {
  isPlaced = false;
  lines = 0;
  private to: number;
  private headerTo = -1;
  private readonly cutter: TextCutter;
  private readonly groups: RowGroup[] = [];
  /** Whether columns were left out in the parts that were drawn. When they weren't, the others hardly have any either. */
  private hasLinks: boolean | undefined;

  constructor(private readonly page: Page, private readonly key: string, readonly from: number) {
    this.to = from;
    this.cutter = new TextCutter(getTableWidth(page.look.columns), true);
  }

  add(text: string, from: number, end: number): void {
    const isHead = this.headerTo < 0 && this.lines < MAX_HEADER_LINES;
    this.lines += 1;
    const before = this.to;
    this.to = end;
    if (isHead) {
      if (isTableSeparator(text.slice(from, end))) this.headerTo = end;
      return;
    }
    if (this.headerTo < 0 && this.cutter.lines === 0) this.cutter.addLines(this.from, before, MAX_HEADER_LINES, MAX_HEADER_LINES);
    this.cutter.add(text, from, end);
  }

  get isLong(): boolean {
    return this.cutter.lines > 0 && (this.lines > PIECE_LINES || this.to - this.from > PIECE_CHARS);
  }

  /** Where it ends, and how many rows it probably takes. */
  get size(): { readonly end: number; readonly rows: number } {
    return { end: this.to, rows: this.lines + 3 };
  }

  finish(): void {
    this.cutter.close();
  }

  rows(): RowGroup[] {
    const { pieces } = this.cutter;
    while (this.groups.length < pieces.length) this.groups.push(this.piece(pieces[this.groups.length]!));
    const rest = this.cutter.rest();
    return rest ? [...this.groups, this.piece(rest)] : this.groups;
  }

  private piece(piece: TextPiece): RowGroup {
    const { page: { look: { cols, columns, theme }, read }, from, headerTo } = this;
    const draw = (text: string): DrawnRow[] => {
      const rows = oneBreak(text).split('\n');
      if (headerTo < 0) return rows.map((row) => formatMarkdownProseLine(row, theme, getTerminalWidth(columns)));
      const header = oneBreak(read().slice(from, headerTo)).split('\n');
      const drawn = renderMarkdownTable([...header, ...rows], theme, getTableWidth(columns), { repeatsHeader: piece.line > 0, whole: this.whole() });
      this.hasLinks ||= drawn.some((row) => row.opens !== undefined);
      return placeRows(drawn, cols);
    };
    const mayLink = (): boolean => headerTo >= 0 && this.hasLinks !== false;
    return pieceGroup(read, { ...piece, rows: piece.rows + 4 }, { key: this.key, cols, draw, text: withoutMarks, mayLink });
  }

  private whole(): FullTable {
    const { read } = this.page;
    const markdown = (): string => oneBreak(read().slice(this.from, this.to)).split('\n').map(sanitizeDisplayText).join('\n');
    return { id: createHash('sha256').update(this.key).digest('hex').slice(0, 12), get markdown() { return markdown(); } };
  }
}

/**
 * Long Markdown as groups of rows. What was read of it once is not read again when more of it
 * comes, so its end shows as quickly as that of a short text while it is being written.
 */
export class LongMarkdown {
  private source = '';
  private page: Page | undefined;
  private parts: Array<RowGroup | LongCode | LongTable> = [];
  private prose = new TextCutter(1);
  /** How many pieces of `prose` are among `parts`. */
  private placed = 0;
  /** Where the first line begins that wasn't read yet. */
  private at = 0;
  private code: LongCode | undefined;
  private table: LongTable | undefined;
  /** Where the newest table begins. */
  private tableAt = -1;
  private built: readonly RowGroup[] = [];

  /** `key` tells the text from others in the transcript. */
  constructor(private readonly key: string) {}

  rows(source: string, look: LongLook): readonly RowGroup[] {
    const { isCodeOpen } = look.options;
    const before = this.page?.look;
    const isSameLook = before?.cols === look.cols && before.columns === look.columns && before.themeKey === look.themeKey;
    const isSame = isSameLook && source === this.source;
    if (isSame && this.parts.every((part) => !(part instanceof LongCode) || part.isShownAs(isCodeOpen))) return this.built;
    if (!isSame && !(isSameLook && source.startsWith(this.source))) this.begin(source, look);
    this.source = source;
    for (let nl = source.indexOf('\n', this.at); nl >= 0; nl = source.indexOf('\n', this.at)) {
      this.takeLine(source, this.at, nl);
      this.at = nl + 1;
    }
    this.built = this.build(isCodeOpen);
    return this.built;
  }

  private begin(source: string, look: LongLook): void {
    this.page = { look, code: codeLook(look.theme, look.options), read: () => this.source };
    this.parts = [];
    this.prose = new TextCutter(Math.max(2, look.cols - 4));
    this.placed = 0;
    const start = source.search(/\S/);
    this.at = start < 0 ? source.length : start;
    this.code = undefined;
    this.table = undefined;
    this.tableAt = -1;
  }

  private takeLine(text: string, from: number, nl: number): void {
    const end = nl > from && text.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl;
    const line = text.slice(from, end);
    if (this.code) {
      const over = endsCode(line, this.code.fence);
      if (!over) this.addCode(text, from, end);
      else this.endCode(over === 'with' ? end : this.code.size.end);
      if (over !== 'before') return;
    }
    const fence = codeFence(line);
    const kind = lineKind(text, from, end);
    if (!fence && kind === 'row' && isTableRow(line)) {
      if (!this.table) this.tableAt = from;
      this.table ??= new LongTable(this.page!, `${this.key}:${from}`, from);
      this.table.add(text, from, end);
      if (this.table.isLong) this.place(this.table);
      return;
    }
    this.endTable();
    if (fence) this.code = new LongCode(this.page!, `${this.key}:${from}`, fence, codeLabel(fence), from, nl + 1);
    else if (kind === 'picture') this.addTogether(from, end, 1, 1);
    else this.addProse(text, from, end);
  }

  private addProse(text: string, from: number, end: number, isWhole = true): void {
    this.prose.add(text, from, end, isWhole);
    this.placeProse();
  }

  private addCode(text: string, from: number, end: number, isWhole = true): void {
    this.code!.add(text, from, end, isWhole);
    if (this.code!.isLong) this.place(this.code!);
  }

  /** Something is long enough to be drawn on its own, after the text before it. */
  private place(part: LongCode | LongTable): void {
    if (part.isPlaced) return;
    part.isPlaced = true;
    if (part instanceof LongCode && part.fence.lead) this.prose.addLines(part.openedAt, part.openedAt + part.fence.lead.length, 1, 1);
    this.prose.close();
    this.placeProse();
    this.parts.push(part);
  }

  private placeProse(): void {
    const { pieces } = this.prose;
    for (; this.placed < pieces.length; this.placed += 1) this.parts.push(this.proseGroup(pieces[this.placed]!));
  }

  private endCode(end: number): void {
    const code = this.code!;
    this.code = undefined;
    code.finish();
    if (!code.isPlaced) this.addTogether(code.openedAt, end, code.lines + 2, code.lines);
  }

  private endTable(): void {
    const { table } = this;
    if (!table) return;
    this.table = undefined;
    table.finish();
    if (!table.isPlaced) this.addTogether(table.from, table.size.end, table.lines, table.size.rows);
  }

  private addTogether(from: number, end: number, lines: number, rows: number): void {
    this.prose.addLines(from, end, lines, rows);
    this.placeProse();
  }

  private proseGroup(piece: TextPiece, isLast = false): RowGroup {
    const { look, code, read } = this.page!;
    const draw = (text: string): DrawnRow[] => {
      if (piece.join !== undefined) return [formatMarkdownInline(stripAllAnsi(text), look.theme)];
      const rows = renderMarkdownRows(oneBreak(text), look.theme, look.columns, look.options);
      while (isLast && rows.length > 1 && isBlank(rows.at(-1)!)) rows.pop();
      return placeRows(rows, look.cols);
    };
    const hasTable = piece.from <= this.tableAt && this.tableAt < piece.to;
    const mayLink = (): boolean => hasTable;
    return pieceGroup(read, piece, { key: this.key, cols: look.cols, draw, version: coloursOf(code), text: withoutMarks, mayLink });
  }

  private build(isCodeOpen: (id: string) => boolean): RowGroup[] {
    const text = this.source;
    let line: LastLine | undefined = this.at < text.length ? { from: this.at, end: text.length } : undefined;
    const last = text.slice(this.at);
    if (this.code && last.trim() && endsCode(last, this.code.fence) === 'before') this.endCode(this.code.size.end);
    if (line && this.code) {
      if (!last.trim() || mayEndCode(last, this.code.fence)) line = undefined;
      else this.addCode(text, line.from, line.end, false);
    } else if (line && !codeFence(last)) {
      const kind = lineKind(text, line.from, line.end);
      if (kind === 'prose' && line.end - line.from > PIECE_CHARS) this.endTable();
      if (kind === 'prose' && !this.table) this.addProse(text, line.from, line.end, false);
      if (kind === 'picture') line = undefined;
    }
    const rows: RowGroup[] = [];
    for (const part of this.parts) {
      if (part instanceof RowGroup) rows.push(part);
      else for (const group of part instanceof LongCode ? part.rows(isCodeOpen, part === this.code ? line : undefined) : part.rows()) rows.push(group);
    }
    const rest = this.rest(line);
    if (rest && text.slice(rest.from, rest.to).trim()) rows.push(this.proseGroup(rest, true));
    return rows;
  }

  /** What isn't in `parts` yet. */
  private rest(line: LastLine | undefined): TextPiece | undefined {
    const { code, table } = this;
    if (code?.isPlaced) return undefined;
    if (table?.isPlaced || (!code && !table)) return this.prose.rest(line?.from, line?.end);
    const held = this.prose.rest();
    const from = held?.from ?? code?.openedAt ?? table!.from;
    const { end, rows } = (code ?? table!).size;
    const lines = (code ?? table!).lines + (line ? 1 : 0);
    const more = line ? rowsOfLine(line.end - line.from, this.page!.look.cols) : 0;
    return { from, to: line?.end ?? end, line: 0, lines, rows: (held?.rows ?? 0) + rows + more };
  }
}
