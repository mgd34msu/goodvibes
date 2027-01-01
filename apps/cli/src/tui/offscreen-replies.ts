import { closedRowsWith, MIN_CLOSED_QUERY, saidByLine } from './collapsed-row-text.ts';
import { isRowGroup, RowGroup } from './row-group.ts';
import { isLongText, rowsOfLine } from './text-chunks.ts';
import { forgetRows, paintTurnTree, type TurnTree, type TurnTreePaintContext } from './turn-tree.ts';
import type { LaneEvent, PaintedWorkTree, PaintedWorkTreeBlock } from './work-tree.ts';
import type { DrawnRow, WrappedTranscriptRow } from './wrap-cache.ts';

/**
 * A chat can have any number of replies that did more than write, and the rows of each take time to paint and memory to
 * keep. So only the replies around the screen stand in the transcript row by row. Each of the others stands there as one
 * group, which is painted when the screen or the search gets to it.
 */

/** Rows of replies away from the screen that stay for whoever comes back to them. */
const MAX_KEPT_ROWS = 4_000;
/** Above and below the screen, so many more screens are there row by row. */
export const SCREENS_AROUND = 2;

export interface FarLook {
  readonly paintsWith: () => TurnTreePaintContext;
  /** Whether there is time in this frame to paint one only to search it. */
  readonly canSearch: () => boolean;
}

/** What was painted once, without its cells: enough to search it. */
interface Said {
  readonly rows: readonly string[];
  readonly blocks: readonly PaintedWorkTreeBlock[];
  /** The rows above the first of the reply itself. */
  readonly above: number;
}

/** The row above a reply has the names of its columns, or is blank when one belongs there. */
const rowsAbove = ({ columnNames }: PaintedWorkTree, hasGap: boolean): DrawnRow[] => (columnNames ? [columnNames] : hasGap ? [''] : []);

function rowsOf(painted: PaintedWorkTree, hasGap: boolean): DrawnRow[] {
  const own = painted.lines.flatMap((row) => (isRowGroup(row) ? row.readRows(row.cols).map(({ line }) => line) : [row]));
  return [...rowsAbove(painted, hasGap), ...own];
}

export class FarReply extends RowGroup {
  private said: Said | undefined;
  private hits: { readonly state: string; readonly rows: readonly number[] } | undefined;

  constructor(
    readonly tree: TurnTree,
    /** Whether the blank row above it is part of it. */
    private readonly hasGap: boolean,
    private readonly look: FarLook,
    rows: { readonly cols: number; readonly estimate: number; readonly isExact: boolean },
  ) {
    super({
      ...rows,
      key: tree.id,
      draw: () => rowsOf(paintTurnTree(tree, look.paintsWith()), hasGap),
      text: () => '',
      version: () => `${look.paintsWith().themeKey}:${look.paintsWith().syntaxHighlighter.generation}`,
    });
    this.madeFor = tree.version;
  }

  private readonly madeFor: number;

  isFor(version: number, cols: number, hasGap: boolean): boolean {
    return this.madeFor === version && this.cols === cols && this.hasGap === hasGap;
  }

  override get isWholeReply(): boolean {
    return true;
  }

  override isSearched(): boolean {
    return this.said !== undefined;
  }

  override readRows(cols: number): readonly WrappedTranscriptRow[] {
    const rows = super.readRows(cols);
    forgetRows(this.tree);
    return rows;
  }

  private read(): Said | undefined {
    if (this.said || !this.look.canSearch()) return this.said;
    const painted = paintTurnTree(this.tree, this.look.paintsWith());
    this.said = {
      rows: rowsOf(painted, this.hasGap).map((row) => (typeof row === 'string' ? row : saidByLine(row))),
      blocks: painted.blocks,
      above: rowsAbove(painted, this.hasGap).length,
    };
    forgetRows(this.tree);
    return this.said;
  }

  /** The rows that show `query` or hide it. */
  private rowsWith(query: string): readonly number[] {
    const said = this.read();
    if (!said) return [];
    const state = `${this.tree.bodies.size}:${query}`;
    if (this.hits?.state !== state) {
      const { rows, blocks, above } = said;
      const read = (from: number, to: number): string => rows.slice(from + above, to + above).join('\n');
      const closed = query.length >= MIN_CLOSED_QUERY ? closedRowsWith(this.tree, blocks, read, query) : new Map<number, PaintedWorkTreeBlock>();
      this.hits = { state, rows: rows.flatMap((text, row) => (text.includes(query) || closed.has(row - above) ? [row] : [])) };
    }
    return this.hits.rows;
  }

  override countLinesWith(query: string): number {
    return this.rowsWith(query).length;
  }

  override rowWith(query: string, nth: number): number {
    return this.rowsWith(query)[nth] ?? 0;
  }

  override forgetSearch(): void {
    this.said = undefined;
    this.hits = undefined;
  }
}

/** About how many rows it takes, as long as it was never painted. */
function estimateRows({ events }: TurnTree, cols: number): number {
  const width = Math.max(2, cols - 12);
  return events.reduce((sum, ev) => {
    if ((ev.kind !== 'row' && ev.kind !== 'answer') || ev.markdown === undefined) return sum + 1;
    return sum + ev.markdown.split('\n').reduce((rows, line) => rows + rowsOfLine(line.length, width), 1);
  }, 1);
}

/** What stands in the transcript for a reply that is far. `hasGap`: the blank row before it goes into it. */
export function farReply(tree: TurnTree, cols: number, hasGap: boolean, look: FarLook): FarReply {
  const before = tree.farGroup;
  if (before?.isFor(tree.version, cols, hasGap)) return before;
  const { painted, paintKey, version } = tree;
  const isExact = paintKey.startsWith(`${version}:${cols}:`);
  const estimate = isExact || (paintKey && !before) ? rowsAbove(painted, hasGap).length + painted.lines.length : before?.count(cols) ?? estimateRows(tree, cols);
  before?.release();
  tree.farGroup = new FarReply(tree, hasGap, look, { cols, estimate, isExact });
  return tree.farGroup;
}

const isRunning = (ev: LaneEvent): boolean => (ev.kind === 'bead'
  ? ev.status === 'running'
  : (ev.kind === 'head' || ev.kind === 'spawn') && ev.startedAt !== undefined && ev.elapsedMs === undefined);

const hasLongText = (ev: LaneEvent): boolean =>
  ((ev.kind === 'row' || ev.kind === 'answer') && isLongText(ev.markdown ?? '')) || (ev.kind === 'row' && ev.body !== undefined && isLongText(ev.body.text));

/**
 * One that is still at work has rows that change by themselves, and one with a long text is there in groups already. One
 * that has the selected row keeps it.
 */
const canBeFar = (tree: TurnTree, focusedId: string | undefined): boolean =>
  !tree.painted.lines.some(isRowGroup)
  && !tree.events.some((ev) => isRunning(ev) || hasLongText(ev))
  && !(focusedId !== undefined && tree.painted.blocks.some((b) => b.id === focusedId || b.members?.includes(focusedId)));

/** Whether something in it failed, which may be folded away. */
export const hasProblem = ({ events }: TurnTree): boolean =>
  events.some((ev) => (ev.kind === 'bead' ? ev.status === 'error' || ev.status === 'warn' : (ev.kind === 'spawn' || ev.kind === 'folded') && ev.problem === true));

let timesNear = 0;

/** Brings a reply back, row by row. */
export function bringNear(tree: TurnTree): void {
  timesNear += 1;
  tree.nearAt = timesNear;
  tree.isFar = false;
  tree.farGroup?.release();
  tree.farGroup = undefined;
}

/**
 * Decides which replies stand in the transcript row by row: those that are `near`, and as many others as may be kept, the
 * ones that were there last first. Of those that never were on the screen only the newest are, which is where a chat opens.
 */
export function placeReplies(
  trees: readonly TurnTree[],
  near: ReadonlySet<TurnTree>,
  { cols, focusedId, newestRows }: { readonly cols: number; readonly focusedId: string | undefined; readonly newestRows: number },
): void {
  near.forEach(bringNear);
  const others = trees.filter((tree) => !tree.isFar && !near.has(tree)).reverse().sort((a, b) => b.nearAt - a.nearAt);
  let kept = 0;
  let unseen = 0;
  for (const tree of others) {
    const staysFor = tree.nearAt > 0 || unseen < newestRows ? MAX_KEPT_ROWS : 0;
    if (kept >= staysFor && canBeFar(tree, focusedId)) {
      tree.isFar = true;
      continue;
    }
    const rows = tree.paintKey ? tree.painted.lines.length : estimateRows(tree, cols);
    kept += rows;
    if (tree.nearAt === 0) unseen += rows;
  }
}
