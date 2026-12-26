import { wrapJoinOf, type FoldedCode, type FullTable, type Line } from './cell-grid.ts';
import { computeWrappedTranscriptRows, type DrawnRow, type TranscriptRow, type WrappedTranscriptRow } from './wrap-cache.ts';

/**
 * A long text in the transcript is kept as groups of rows. A group is drawn when it comes on the
 * screen, and what was looked at longest ago is given up again, so a text takes no longer to show
 * and no more memory the longer it is, and scrolling still reaches all of it.
 */

/** Rows that stay drawn, many screens of them. */
const MAX_DRAWN_ROWS = 4_000;

/** The groups that are drawn, the one used last at the end. */
const drawnGroups = new Set<RowGroup>();
let drawnRows = 0;

/** Goes up when drawing a group shows that it has other rows to select than was known. */
let linkChanges = 0;
export const countLinkChanges = (): number => linkChanges;

export interface RowGroupOptions {
  /** The screen columns `estimate` is for. */
  readonly cols: number;
  /** How many rows it takes, as well as that can be told without drawing it. */
  readonly estimate: number;
  /** It takes just as many: it stood there row by row before. */
  readonly isExact?: boolean | undefined;
  readonly draw: () => readonly DrawnRow[];
  /** Its text, for the search. */
  readonly text: () => string;
  /** Names its rows that can be selected. It is the same when the group is made again. */
  readonly key: string;
  /** It goes on in the middle of a line, and this stands between it and the group before when both are copied. */
  readonly join?: string | undefined;
  /** It is drawn again when this has changed, as when better colours for its code are there. */
  readonly version?: (() => unknown) | undefined;
  /** It is the one row that folds this code. */
  readonly folds?: FoldedCode | undefined;
  /** Some of its rows may be links, which only drawing it tells. */
  readonly mayLink?: (() => boolean) | undefined;
  /** The turn or agent it is part of. */
  readonly ownerId?: string | undefined;
}

/** A row of a group that can be selected. It is known also while the group isn't drawn. */
export interface GroupLink {
  readonly group: RowGroup;
  readonly at: number;
  /** Tells it from all others in the transcript. */
  readonly name: string;
  readonly table?: FullTable | undefined;
  readonly code?: FoldedCode | undefined;
}

/** How the selected row is painted; `look` tells one way from another. */
export interface SelectedLook {
  readonly look: string;
  readonly paint: (line: Line) => Line;
}

interface Made {
  readonly rows: WrappedTranscriptRow[];
  /** The rows as they were made, with what they open or fold in their first cell. */
  readonly sources: readonly Line[];
}

interface Drawn extends Made {
  readonly cols: number;
  readonly version: unknown;
  /** The row that stands there as the selected one, and how it is otherwise. */
  selected?: { readonly at: number; readonly look: string; readonly ordinary: WrappedTranscriptRow } | undefined;
}

const NO_LINKS: readonly GroupLink[] = [];

/** Whether two rows show the same line of the text, or the same row of a table. */
const goesOn = (before: Line, line: Line): boolean =>
  wrapJoinOf(line) !== undefined || (line[0]?.copyAs !== undefined && line[0].copyAs === before[0]?.copyAs);

/** The row in which `query` begins among those that show one line, or -1. It can stand across two of them. */
function rowOfMatch(rows: readonly WrappedTranscriptRow[], query: string): number {
  const at = rows.findIndex((row) => row.plainLower.includes(query));
  if (at >= 0 || rows.length < 2) return at;
  const starts: number[] = [];
  let text = '';
  for (const { line } of rows) {
    const content = line.flatMap((cell) => (cell.chrome === true ? [] : [cell.char])).join('').trimEnd().toLowerCase();
    if (starts.length > 0) text += wrapJoinOf(line) ?? ' ';
    starts.push(text.length);
    text += content;
  }
  const found = text.indexOf(query);
  return found < 0 ? -1 : starts.findLastIndex((start) => start <= found);
}

export class RowGroup {
  private drawn: Drawn | undefined;
  private measured: { readonly cols: number; readonly rows: number } | undefined;
  private known: readonly GroupLink[];
  private selection: (SelectedLook & { readonly at: number }) | undefined;
  private found: { readonly query: string; readonly lines: number } | undefined;
  private lowerText: string | undefined;

  constructor(protected readonly options: RowGroupOptions) {
    const { folds, key, isExact, cols, estimate } = options;
    if (isExact) this.measured = { cols, rows: estimate };
    this.known = folds ? [{ group: this, at: 0, name: `${key}:0`, code: folds }] : NO_LINKS;
  }

  get key(): string {
    return this.options.key;
  }

  get ownerId(): string | undefined {
    return this.options.ownerId;
  }

  /** Whether it stands for all of a reply, which has rows of its own at other times. */
  get isWholeReply(): boolean {
    return false;
  }

  /** Whether `countLinesWith` knows its text. */
  isSearched(): boolean {
    return true;
  }

  /** The screen columns it was made for. */
  get cols(): number {
    return this.options.cols;
  }

  /** The rows it takes on a screen this wide: how many it took when it was drawn, or as many as it probably takes. */
  count(cols: number): number {
    if (this.measured?.cols === cols) return this.measured.rows;
    const { estimate } = this.options;
    return cols === this.options.cols ? estimate : Math.max(1, Math.round((estimate * this.options.cols) / Math.max(1, cols)));
  }

  /** Whether `count` is known and not only estimated. */
  isMeasured(cols: number): boolean {
    return this.measured?.cols === cols;
  }

  rows(cols: number): readonly WrappedTranscriptRow[] {
    const version = this.options.version?.();
    if (this.drawn?.cols !== cols || this.drawn.version !== version) {
      this.release();
      const made = this.make(cols);
      this.drawn = { cols, version, ...made };
      this.measured = { cols, rows: made.rows.length };
      drawnRows += made.rows.length;
      this.noteLinks(made.sources);
      this.paintSelection();
    }
    drawnGroups.delete(this);
    drawnGroups.add(this);
    for (const oldest of drawnGroups) {
      if (drawnRows <= MAX_DRAWN_ROWS || oldest === this) break;
      oldest.release();
    }
    return this.drawn.rows;
  }

  /** Its rows for reading them once. What it draws for that isn't kept. */
  readRows(cols: number): readonly WrappedTranscriptRow[] {
    return this.drawn?.cols === cols ? this.drawn.rows : this.make(cols).rows;
  }

  protected make(cols: number): Made {
    const rows: WrappedTranscriptRow[] = [];
    for (const drawn of this.options.draw()) for (const row of computeWrappedTranscriptRows(drawn, cols)) rows.push(row);
    this.joinFirst(rows);
    return { rows, sources: rows.map(({ line }) => line) };
  }

  protected joinFirst(rows: readonly WrappedTranscriptRow[]): void {
    const first = rows[0]?.line[0];
    if (first && this.options.join !== undefined) first.wrapJoin = this.options.join;
  }

  private noteLinks(sources: readonly Line[]): void {
    const links: GroupLink[] = [];
    sources.forEach((line, at) => {
      const { opens: table, folds: code } = line[0] ?? {};
      if (table || code) links.push({ group: this, at, name: `${this.key}:${links.length}`, table, code });
    });
    if (links.length !== this.known.length || links.some(({ at }, i) => this.known[i]!.at !== at)) linkChanges += 1;
    this.known = links.length > 0 ? links : NO_LINKS;
  }

  /** Give up what is drawn. It is drawn again when it is needed. */
  release(): void {
    if (!this.drawn) return;
    drawnRows -= this.drawn.rows.length;
    this.drawn = undefined;
    drawnGroups.delete(this);
  }

  has(line: Line): boolean {
    return this.drawn?.rows.some((row) => row.line === line) ?? false;
  }

  /** One of its rows as it stands on the screen, while it is drawn. */
  shown(at: number): Line | undefined {
    return this.drawn?.rows[at]?.line;
  }

  /** The rows that can be selected, as far as they are known. */
  links(): readonly GroupLink[] {
    return this.known;
  }

  /** Whether drawing it could show rows to select that are not in `links`. */
  hidesLinks(): boolean {
    return this.measured === undefined && this.options.mayLink?.() === true;
  }

  /** Shows this row as the selected one, or with undefined none. */
  select(at: number | undefined, look?: SelectedLook): void {
    this.selection = at !== undefined && look ? { ...look, at } : undefined;
    this.paintSelection();
  }

  private paintSelection(): void {
    const { drawn, selection } = this;
    if (!drawn) return;
    const { selected, rows } = drawn;
    if (selected?.at === selection?.at && selected?.look === selection?.look) return;
    if (selected) rows[selected.at] = selected.ordinary;
    drawn.selected = undefined;
    const source = selection && drawn.sources[selection.at];
    if (!source) return;
    const { at, look, paint } = selection;
    drawn.selected = { at, look, ordinary: rows[at]! };
    rows[at] = computeWrappedTranscriptRows(this.paintSelected(source, at, paint), drawn.cols)[0]!;
  }

  protected paintSelected(source: Line, _at: number, paint: SelectedLook['paint']): Line {
    return paint(source);
  }

  /** The same rows with something put around each, as beside the lanes of a turn. Then they fill `cols` columns. */
  placed(place: (row: Line, at: number, isSelected: boolean) => Line, cols: number, ownerId?: string): RowGroup {
    return new PlacedRowGroup(this, place, { ...this.options, cols, ownerId });
  }

  /** How many of its lines have `query` in them, which is in lower case. The same whether it is drawn or not. */
  countLinesWith(query: string): number {
    if (this.found?.query === query) return this.found.lines;
    this.lowerText ??= this.options.text().toLowerCase();
    let lines = 0;
    for (let at = this.lowerText.indexOf(query); at >= 0; at = this.lowerText.indexOf(query, at)) {
      lines += 1;
      at = this.lowerText.indexOf('\n', at);
      if (at < 0) break;
    }
    this.found = { query, lines };
    return lines;
  }

  /** Which of its rows shows the `nth` line that has `query` in it. */
  rowWith(query: string, nth: number, cols: number): number {
    const rows = this.rows(cols);
    const hits: number[] = [];
    for (let from = 0, to = 0; from < rows.length; from = to) {
      to = from + 1;
      while (to < rows.length && goesOn(rows[to - 1]!.line, rows[to]!.line)) to += 1;
      const at = rowOfMatch(rows.slice(from, to), query);
      if (at >= 0) hits.push(from + at);
    }
    const lines = this.countLinesWith(query);
    // Text that is marked up in between is near its place in the text.
    return hits[Math.min(nth, hits.length - 1)] ?? Math.min(rows.length - 1, Math.floor((nth / Math.max(1, lines)) * rows.length));
  }

  /** The search is over. */
  forgetSearch(): void {
    this.found = undefined;
    this.lowerText = undefined;
  }
}

/** A group whose rows stand beside something else. */
class PlacedRowGroup extends RowGroup {
  constructor(
    private readonly inner: RowGroup,
    private readonly place: (row: Line, at: number, isSelected: boolean) => Line,
    options: RowGroupOptions,
  ) {
    super(options);
  }

  protected override make(cols: number): Made {
    // The rows inside are as wide as they were made to be.
    const sources = this.inner.readRows(this.inner.cols).map(({ line }) => line);
    const rows = sources.map((line, at) => computeWrappedTranscriptRows(this.place(line, at, false), cols)[0]!);
    this.joinFirst(rows);
    return { rows, sources };
  }

  protected override paintSelected(source: Line, at: number, paint: SelectedLook['paint']): Line {
    return this.place(paint(source), at, true);
  }
}

export const isRowGroup = (row: TranscriptRow | GroupLink | undefined): row is RowGroup => row instanceof RowGroup;
