import type { FoldedCode, Line } from './cell-grid.ts';
import { REPLY_CODE_LINES, type ToolBody } from './code-rows.ts';
import type { TurnTree } from './turn-tree.ts';
import type { LaneEvent, PaintedWorkTreeBlock, ProseEvent } from './work-tree.ts';

/** What a search finds in a reply that doesn't show: what its closed calls, folded agents and cut-off outputs hold. */

/** One letter is found in nearly everything. */
export const MIN_CLOSED_QUERY = 2;

/** What a painted row says, in lower case. */
export const saidByLine = (line: Line): string => line.map((c) => c.char).join('').trimEnd().toLowerCase();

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

/** Enough of a line to know it by, and little enough to stand on one row. */
const KNOWN_BY = 24;

/** Whether text that is opened, but only in part, has the query in what is left out. `shown` are the rows that show. */
function isLeftOut(text: string, query: string, shown: () => string): boolean {
  let rows: string | undefined;
  for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + query.length)) {
    const start = Math.max(text.lastIndexOf('\n', at) + 1, at - KNOWN_BY);
    const end = text.indexOf('\n', at);
    rows ??= shown();
    if (!rows.includes(text.slice(start, Math.min(end < 0 ? text.length : end, at + query.length)).trim())) return true;
  }
  return false;
}

const hiddenCode = new WeakMap<FoldedCode, string>();

/** What long code in a reply doesn't show while it is folded. */
export function hiddenIn(code: FoldedCode): string {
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

/**
 * The rows of a reply that hold `query` without showing it, by their numbers in it, and what opens each. `blocks` are those
 * of the reply as it was painted, and `said` tells what is on these of its rows, in lower case.
 */
export function closedRowsWith(
  tree: TurnTree,
  blocks: readonly PaintedWorkTreeBlock[],
  said: (from: number, to: number) => string,
  query: string,
): ReadonlyMap<number, PaintedWorkTreeBlock> {
  const found = new Map<number, PaintedWorkTreeBlock>();
  const byId = new Map(tree.events.map((ev) => [ev.id, ev]));
  const bodyHas = (ev: LaneEvent): boolean => {
    const body = tree.bodies.get(ev.id) ?? (ev.kind === 'bead' || ev.kind === 'row' ? ev.body : undefined);
    return body !== undefined && bodyText(body).includes(query);
  };
  const rowHas = (ev: LaneEvent): boolean => {
    if (ev.kind === 'row' || ev.kind === 'answer') return proseText(ev).includes(query);
    const words = ev.kind === 'bead' ? [ev.tool, ev.arg, ...(ev.result ?? []).map((p) => p.text)].filter(Boolean).join(' ')
      : ev.kind === 'spawn' ? `${ev.label} ${ev.note ?? ''}` : '';
    return words.toLowerCase().includes(query);
  };
  /** What is put away of the lane started by the event `id`. */
  const workHas = (id: string): boolean => {
    const at = tree.events.findIndex((ev) => ev.id === id);
    const own = tree.events[at];
    return own?.kind === 'spawn' && tree.events.slice(at + 1, at + 1 + (own.ownEvents ?? 0)).some((ev) => rowHas(ev) || bodyHas(ev));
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
      isFound = block.isWorkAway ? workHas(block.id) : Boolean(block.folded) && laneHas(block.id);
    } else if (!block.open) {
      isFound = (block.members ?? [block.id]).some((id) => {
        const ev = byId.get(id);
        return ev !== undefined && (bodyHas(ev) || (block.members !== undefined && rowHas(ev)));
      });
    } else if (block.moreRow !== undefined) {
      const ev = byId.get(block.id);
      const body = tree.bodies.get(block.id) ?? (ev?.kind === 'bead' ? ev.body : undefined);
      row = block.moreRow;
      isFound = body !== undefined && isLeftOut(bodyText(body), query, () => said(block.startRow + 1, block.endRow + 1));
    }
    if (isFound) found.set(row, block);
  }
  return found;
}
