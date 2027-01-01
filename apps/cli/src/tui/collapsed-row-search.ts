import type { Line } from './cell-grid.ts';
import { closedRowsWith, hiddenIn, MIN_CLOSED_QUERY, saidByLine } from './collapsed-row-text.ts';
import { isRowGroup } from './row-group.ts';
import { isInFarReply, persistSessionFolds, rebuildTranscriptLines, shownTreeRow, transcriptTrees, type TuiSessionState } from './tui-state.ts';
import type { PaintedWorkTreeBlock } from './work-tree.ts';
import { isLine } from './wrap-cache.ts';

/**
 * What a search finds in rows that are closed: calls, agents that are put away, and the ends of
 * long outputs and code. The row counts as one match, and is opened when the search gets to it.
 */

export function closedQuery(s: TuiSessionState): string | undefined {
  const query = s.search.active ? s.search.query.trim().toLowerCase() : '';
  return query.length >= MIN_CLOSED_QUERY ? query : undefined;
}

/** The closed rows with the query inside, as they are drawn now, and what opens each. Replies far from the screen know theirs themselves. */
export function closedMatches(s: TuiSessionState): ReadonlyMap<Line, PaintedWorkTreeBlock> {
  const found = new Map<Line, PaintedWorkTreeBlock>();
  const query = closedQuery(s);
  if (query === undefined) return found;
  for (const tree of transcriptTrees(s)) {
    if (tree.isFar) continue;
    const { blocks, lines } = tree.painted;
    const said = (from: number, to: number): string => lines.slice(from, to).filter(isLine).map(saidByLine).join('\n');
    for (const [row, block] of closedRowsWith(tree, blocks, said, query)) {
      const line = lines[row];
      if (isLine(line)) found.set(line, block);
    }
  }
  const { blocks, lines } = s.cachedWorkTree;
  for (const block of blocks) {
    if (!block.code || block.code.open) continue;
    const row = lines[block.startRow];
    const line = shownTreeRow(s, block.startRow);
    if (!row || !line) continue;
    // The row that ends long code knows itself what it puts away.
    const isFound = Array.isArray(row) || isRowGroup(row) ? hiddenIn(block.code).includes(query) : row.group.countLinesWith(query) > 0;
    if (isFound) found.set(line, block);
  }
  return found;
}

/** An agent in a workflow in an agent, a shared row in it, a call on that row and the end of its output. */
export const MAX_ROWS_TO_OPEN = 12;

/** The closed row the search is at in the last frame, if what it found is not showing. */
export function searchedClosedRow(s: TuiSessionState): PaintedWorkTreeBlock | undefined {
  const frame = s.compositor.getLastFrame();
  const line = frame?.searchRow !== undefined ? frame.historyLines.at(frame.searchRow) : undefined;
  return line && closedMatches(s).get(line);
}

/** After each frame: open the row the search went to, one level a frame, until what it found shows. */
export function openSearchedRow(s: TuiSessionState, renderNow: () => void): void {
  const left = s.search.rowsToOpen ?? 0;
  if (left === 0) return;
  const frame = s.compositor.getLastFrame();
  // Its rows are there with one of the next frames.
  if (frame?.searchRow === undefined ? frame?.searchGoesOn : isInFarReply(s, frame.searchRow)) return;
  const block = searchedClosedRow(s);
  if (!block) {
    s.search = { ...s.search, rowsToOpen: 0 };
    return;
  }
  // Opening adds matches, so count from the first.
  const count = frame!.searchMatchCount;
  s.search = { ...s.search, matchIndex: ((s.search.matchIndex % count) + count) % count, rowsToOpen: left - 1 };
  s.workTreeFocus.openRow(block);
  if (block.code) rebuildTranscriptLines(s);
  persistSessionFolds(s, s.activeSessionId);
  renderNow();
}
