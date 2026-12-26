import type { FoldedCode, Line } from './cell-grid.ts';
import { REPLY_CODE_LINES, type ToolBody } from './code-rows.ts';
import type { TurnTree } from './turn-tree.ts';
import { isRowGroup } from './row-group.ts';
import { persistSessionFolds, rebuildTranscriptLines, shownTreeRow, transcriptTrees, type TuiSessionState } from './tui-state.ts';
import type { LaneEvent, PaintedWorkTreeBlock, ProseEvent } from './work-tree.ts';
import { isLine } from './wrap-cache.ts';

/**
 * What a search finds in rows that are closed: calls, agents that are put away, and the ends of
 * long outputs and code. The row counts as one match, and is opened when the search gets to it.
 */

/** One letter is found in nearly everything. */
const MIN_QUERY = 2;

export function closedQuery(s: TuiSessionState): string | undefined {
  const query = s.search.active ? s.search.query.trim().toLowerCase() : '';
  return query.length >= MIN_QUERY ? query : undefined;
}

const lowered = new WeakMap<ToolBody, string>();

function bodyText(body: ToolBody): string {
  let text = lowered.get(body);
  if (text === undefined) {
    text = `${body.error ?? ''}\n${body.text}`.toLowerCase();
    lowered.set(body, text);
  }
  return text;
}

const loweredProse = new WeakMap<ProseEvent, string>();

function proseText(ev: ProseEvent): string {
  let text = loweredProse.get(ev);
  if (text === undefined) {
    text = (ev.markdown ?? '').toLowerCase();
    loweredProse.set(ev, text);
  }
  return text;
}

const lineText = (line: Line): string => line.map((c) => c.char).join('').toLowerCase();

/** Enough of a line to know it by, and little enough to stand on one row. */
const KNOWN_BY = 24;

/** Whether text that is opened, but only in part, has the query in what is left out. */
function isLeftOut(text: string, query: string, shown: readonly Line[]): boolean {
  let rows: string | undefined;
  for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + query.length)) {
    const start = Math.max(text.lastIndexOf('\n', at) + 1, at - KNOWN_BY);
    const end = text.indexOf('\n', at);
    rows ??= shown.map(lineText).join('\n');
    if (!rows.includes(text.slice(start, Math.min(end < 0 ? text.length : end, at + query.length)).trim())) return true;
  }
  return false;
}

const hiddenCode = new WeakMap<FoldedCode, string>();

/** What long code in a reply doesn't show while it is folded. */
function hiddenIn(code: FoldedCode): string {
  let hidden = hiddenCode.get(code);
  if (hidden === undefined) {
    const { code: text } = code;
    let at = text.indexOf('\n');
    for (let line = 1; line < REPLY_CODE_LINES && at >= 0; line += 1) at = text.indexOf('\n', at + 1);
    hidden = at < 0 ? '' : text.slice(at).toLowerCase();
    hiddenCode.set(code, hidden);
  }
  return hidden;
}

function closedInTree(tree: TurnTree, query: string, found: Map<Line, PaintedWorkTreeBlock>): void {
  const { blocks, lines } = tree.painted;
  const byId = new Map(tree.events.map((ev) => [ev.id, ev]));
  const bodyHas = (ev: LaneEvent): boolean => {
    const body = tree.bodies.get(ev.id) ?? (ev.kind === 'bead' || ev.kind === 'row' ? ev.body : undefined);
    return body !== undefined && bodyText(body).includes(query);
  };
  const rowHas = (ev: LaneEvent): boolean => {
    if (ev.kind === 'row' || ev.kind === 'answer') return proseText(ev).includes(query);
    const said = ev.kind === 'bead' ? [ev.tool, ev.arg, ...(ev.result ?? []).map((p) => p.text)].filter(Boolean).join(' ')
      : ev.kind === 'spawn' ? `${ev.label} ${ev.note ?? ''}` : '';
    return said.toLowerCase().includes(query);
  };
  /** What the lane started by the event `id` holds, with the lanes started from it. */
  const laneHas = (id: string): boolean => {
    const lanes = new Set<string>();
    return tree.events.some((ev) => {
      if (ev.kind === 'spawn' && (ev.id === id || lanes.has(ev.parent))) {
        lanes.add(ev.lane);
        return ev.id !== id && rowHas(ev);
      }
      return (ev.kind === 'bead' || ev.kind === 'row') && lanes.has(ev.lane) && (rowHas(ev) || bodyHas(ev));
    });
  };
  for (const block of blocks) {
    if (block.code) continue;
    let isFound = false;
    let row = block.startRow;
    if (block.kind === 'turn') {
      isFound = Boolean(block.folded) && tree.events.some((ev) => ev.kind !== 'head' && ev.kind !== 'answer' && (rowHas(ev) || bodyHas(ev)));
    } else if (block.kind === 'lane') {
      isFound = Boolean(block.folded) && laneHas(block.id);
    } else if (!block.open) {
      isFound = (block.members ?? [block.id]).some((id) => {
        const ev = byId.get(id);
        return ev !== undefined && (bodyHas(ev) || (block.members !== undefined && rowHas(ev)));
      });
    } else if (block.moreRow !== undefined) {
      const ev = byId.get(block.id);
      const body = tree.bodies.get(block.id) ?? (ev?.kind === 'bead' ? ev.body : undefined);
      row = block.moreRow;
      isFound = body !== undefined && isLeftOut(bodyText(body), query, lines.slice(block.startRow + 1, block.endRow + 1).filter(isLine));
    }
    const line = lines[row];
    if (isFound && isLine(line)) found.set(line, block);
  }
}

/** The closed rows with the query inside, as they are drawn now, and what opens each. */
export function closedMatches(s: TuiSessionState): ReadonlyMap<Line, PaintedWorkTreeBlock> {
  const found = new Map<Line, PaintedWorkTreeBlock>();
  const query = closedQuery(s);
  if (query === undefined) return found;
  for (const tree of transcriptTrees(s)) closedInTree(tree, query, found);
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
  const block = searchedClosedRow(s);
  if (!block) {
    s.search = { ...s.search, rowsToOpen: 0 };
    return;
  }
  // Opening adds matches, so count from the first.
  const count = s.compositor.getLastFrame()!.searchMatchCount;
  s.search = { ...s.search, matchIndex: ((s.search.matchIndex % count) + count) % count, rowsToOpen: left - 1 };
  s.workTreeFocus.openRow(block);
  if (block.code) rebuildTranscriptLines(s);
  persistSessionFolds(s, s.activeSessionId);
  renderNow();
}
