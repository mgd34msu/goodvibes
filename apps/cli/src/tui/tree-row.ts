import { sanitizeDisplayText } from './ansi-sanitize.ts';
import { createEmptyCell, mixHex, stringToLine, type Cell, type Line } from './cell-grid.ts';
import type { TuiThemeTokens } from './themes.ts';
import { countOf, formatElapsed, type ResultPart, type ToolGroup } from './tool-words.ts';
import { getDisplayWidth, truncateDisplay } from './width.ts';
import type { LaneEvent, PaintedWorkTreeBlock } from './work-tree.ts';

/** One piece of a row's text in one colour. */
export interface TextPart {
  readonly text: string;
  readonly fg: string;
  readonly bg?: string | undefined;
  readonly bold?: boolean | undefined;
  /** Shown, but left out of copied text. */
  readonly chrome?: boolean | undefined;
}

export interface TreeRowText {
  readonly left: readonly TextPart[];
  readonly result?: readonly TextPart[] | undefined;
  readonly time?: TextPart | undefined;
  /** What Enter does on this row, when it is the selected one. */
  readonly enter?: string | undefined;
}

/** Blank columns at the right edge. */
const RIGHT_MARGIN = 2;
/** Times line up at the edge and results line up left of this. */
const TIME_COLUMN = 9;
/** A name keeps at least this much before the parts right of it are left out. */
const MIN_LEFT = 24;

function paint(part: TextPart): Cell[] {
  const text = sanitizeDisplayText(part.text);
  if (!text) return [];
  return stringToLine(text, { width: getDisplayWidth(text), chrome: part.chrome === true }).map((c) => ({
    ...c,
    fg: part.fg,
    bg: part.bg ?? '',
    bold: part.bold === true,
  }));
}

/** Cut a row's parts to `width` columns, ending in `…` when something was cut. */
function fitParts(parts: readonly TextPart[], width: number): Cell[] {
  const out: Cell[] = [];
  let left = Math.max(0, width);
  for (const part of parts) {
    // Leading and trailing spaces are the gaps between parts, so they are kept through the clean-up.
    const [, before = '', body = '', after = ''] = /^( *)(.*?)( *)$/s.exec(part.text) ?? [];
    const text = `${before}${sanitizeDisplayText(body)}${after}`;
    const w = getDisplayWidth(text);
    const shown = w <= left ? text : truncateDisplay(text, left);
    if (shown) {
      out.push(...stringToLine(shown, { width: Math.min(w, left), chrome: part.chrome === true }).map((c) => ({
        ...c,
        fg: part.fg,
        bg: part.bg ?? '',
        bold: part.bold === true,
      })));
    }
    left -= w;
    if (left <= 0) break;
  }
  return out;
}

const gap = (n: number): Cell[] => Array.from({ length: n }, () => createEmptyCell());

/** The selected row's keys, each followed by what it does. */
function keycaps(keys: readonly (readonly [key: string, does: string])[], tokens: TuiThemeTokens): Cell[] {
  return keys.flatMap(([key, does]) => [
    ...[...gap(1), ...paint({ text: key, fg: tokens.text, bold: true }), ...gap(1)].map((c) => ({ ...c, bg: tokens.backgroundElement })),
    ...gap(1), ...paint({ text: does, fg: tokens.text }), ...gap(1),
  ]).map((c) => ({ ...c, chrome: true }));
}

/** The link under a cut-off table when it is the selected row: marked at the left, with its keys after it. */
function selectTableLink(line: Line, focusBar: string, tokens: TuiThemeTokens): Line {
  const end = line.findLastIndex((c) => c.char.trim() !== '') + 1;
  const cells: Line = line.slice(0, end).map((c) => ({
    ...c,
    bold: c.underline,
    fg: c.fg === tokens.textFaint ? tokens.textMuted : c.fg,
  }));
  if (cells[0]) cells[0] = { ...cells[0], char: focusBar, fg: tokens.brand, bold: true };
  const caps = keycaps([['⏎', 'open'], ['y', 'copy whole table']], tokens);
  if (end + 3 + caps.length <= line.length) cells.push(...gap(3), ...caps);
  while (cells.length < line.length) cells.push(createEmptyCell());
  return cells;
}

/** The end of long code in a reply when it is the selected row: marked at the left and filled like other selected rows. */
function selectCodeEnd(line: Line, focusBar: string, tokens: TuiThemeTokens): Line {
  const start = line.findIndex((c) => c.bg !== '');
  const end = line.findLastIndex((c) => c.bg !== '') + 1;
  const tint = line[start]?.bg;
  return line.map((c, i) => {
    if (i === 0) return { ...c, char: focusBar, fg: tokens.brand, bold: true };
    if (i < start || i >= end) return c;
    return {
      ...c,
      fg: c.fg === tokens.textFaint || c.fg === tokens.textMuted ? tokens.text : c.fg,
      bg: c.bg === tint ? selectionFill(tokens, (i - start) / (end - start)) : c.bg,
    };
  });
}

/** A row of a reply as the selected one. */
export function selectTextRow(line: Line, focusBar: string, tokens: TuiThemeTokens): Line {
  return line[0]?.folds ? selectCodeEnd(line, focusBar, tokens) : selectTableLink(line, focusBar, tokens);
}

/** The block of a reply's row that can be selected: the link under a cut-off table, or the end of long code. */
export function textRowBlock(line: Line, name: string, row: number): PaintedWorkTreeBlock | undefined {
  const table = line[0]?.opens;
  const code = line[0]?.folds;
  const at = { startRow: row, endRow: row };
  if (table) return { id: `table:${name}`, kind: 'table', ...at, rawContent: table.markdown, table };
  if (code) return { id: `code:${name}`, kind: 'code', ...at, rawContent: code.code, code };
  return undefined;
}

/**
 * The text of a row, `width` columns wide: the name and argument at the left, the result and the
 * time in columns at the right. The selected row also names its keys there and is filled with the
 * brand colours from its name to the edge.
 */
export function drawRowText(row: TreeRowText, width: number, tokens: TuiThemeTokens, selected: boolean): Line {
  const end = Math.max(1, width - RIGHT_MARGIN);
  const time = row.time ? paint(row.time) : [];
  const result = row.result ? fitParts(row.result, Math.floor(end / 2)) : [];
  const right: Cell[] = [];
  if (selected) {
    const caps = keycaps([...(row.enter ? [['⏎', row.enter] as const] : []), ['y', 'copy']], tokens);
    const parts = [result, time, caps].filter((p) => p.length > 0);
    while (parts.length > 0 && parts.reduce((n, p) => n + p.length + 2, 0) + MIN_LEFT > end) parts.shift();
    parts.forEach((p, i) => right.push(...(i > 0 ? gap(2) : []), ...p));
  } else {
    right.push(...time);
    if (result.length > 0) {
      const room = Math.max(TIME_COLUMN, time.length + 2);
      if (room + result.length + MIN_LEFT <= end) right.unshift(...result, ...gap(room - time.length));
      else if (time.length === 0 && result.length + MIN_LEFT <= end) right.unshift(...result);
    }
    if (time.length + MIN_LEFT / 2 > end) right.length = 0;
  }
  const left = fitParts(row.left, right.length > 0 ? end - right.length - 2 : end);
  const cells: Line = [...left, ...gap(Math.max(0, end - left.length - right.length)), ...right];
  while (cells.length < width) cells.push(createEmptyCell());
  cells.length = width;
  if (!selected) return cells;
  return cells.map((c, i) => (i >= end ? c : {
    ...c,
    fg: c.fg === tokens.textFaint || c.fg === tokens.textMuted ? tokens.text : c.fg,
    bg: c.bg || selectionFill(tokens, i / end),
  }));
}

/** The selected row's fill at `at` of its way from left to right. */
export function selectionFill(tokens: TuiThemeTokens, at: number): string {
  return mixHex(tokens.backgroundPanel, mixHex(tokens.brand, tokens.brandEnd, at), 0.32);
}

export function resultParts(parts: readonly ResultPart[], tokens: TuiThemeTokens): TextPart[] {
  const colors: Readonly<Record<ResultPart['tone'], string>> = {
    plain: tokens.textFaint,
    added: tokens.success,
    removed: tokens.error,
    warn: tokens.warning,
    error: tokens.error,
  };
  return parts.map((p) => ({ text: p.text, fg: colors[p.tone] }));
}

export function timePart(ms: number, fg: string): TextPart {
  return { text: formatElapsed(ms), fg };
}

type Bead = Extract<LaneEvent, { kind: 'bead' }>;

/** Reads, or searches, that succeeded one after another in the same lane, shown as one row. */
export interface BeadGroup {
  readonly kind: ToolGroup;
  readonly members: readonly Bead[];
}

function groupRow(kind: ToolGroup, members: readonly Bead[]): Bead {
  const args = new Set(members.map((m) => m.arg ?? m.id));
  const [only] = args;
  const times = `${members.length} times`;
  const arg = kind === 'search' ? times
    : args.size === 1 ? `${only} ${times}` : `${args.size} files`;
  const total = members.reduce((n, m) => n + (m.count ?? 0), 0);
  return {
    kind: 'bead',
    id: `group:${members[0]!.id}`,
    lane: members[0]!.lane,
    tool: kind === 'read' ? 'Read' : 'Searched',
    arg,
    status: 'ok',
    ...(members.every((m) => m.count !== undefined)
      ? { result: [{ text: kind === 'read' ? countOf(total, 'line') : countOf(total, 'match', 'matches'), tone: 'plain' }] }
      : {}),
    elapsedMs: members.reduce((n, m) => n + (m.elapsedMs ?? 0), 0),
    members: members.map((m) => m.id),
  };
}

/**
 * Put runs of successful reads and searches on one row each, where the first of them was. A run
 * ends at whatever else happens in its lane; calls still running, and ones that failed, keep their
 * own rows without ending it. Opened runs are followed by their calls.
 */
export function groupBeads(events: readonly LaneEvent[], expandedIds: ReadonlySet<string>): readonly LaneEvent[] {
  interface Run { readonly at: number; readonly kind: ToolGroup; readonly members: Bead[] }
  const slots: Array<LaneEvent | Run> = [];
  const isRun = (s: LaneEvent | Run): s is Run => 'members' in s && 'at' in s;
  const open = new Map<string, Run>();
  const parents = new Map<string, string>();
  const close = (lane: string): void => {
    open.delete(`${lane}\0read`);
    open.delete(`${lane}\0search`);
  };
  for (const ev of events) {
    if (ev.kind === 'bead') {
      if (!ev.group) {
        close(ev.lane);
      } else if (ev.status === 'ok') {
        const key = `${ev.lane}\0${ev.group}`;
        const run = open.get(key);
        if (run) {
          run.members.push(ev);
          continue;
        }
        const started: Run = { at: slots.length, kind: ev.group, members: [ev] };
        open.set(key, started);
        slots.push(started);
        continue;
      }
    } else if (ev.kind === 'row') {
      close(ev.lane);
    } else if (ev.kind === 'spawn') {
      parents.set(ev.lane, ev.parent);
      close(ev.parent);
    } else if (ev.kind === 'folded') {
      close(ev.lane);
    } else if (ev.kind === 'merge') {
      close(ev.lane);
      close(parents.get(ev.lane) ?? 'spine');
    } else {
      open.clear();
    }
    slots.push(ev);
  }
  return slots.flatMap((s): readonly LaneEvent[] => {
    if (!isRun(s)) return [s];
    if (s.members.length === 1) return s.members;
    const row = groupRow(s.kind, s.members);
    return isGroupOpen(row, expandedIds) ? [row, ...s.members] : [row];
  });
}

/** A run is open when it was opened itself or one of its calls was, even before it became a run. */
export function isGroupOpen(row: Bead, expandedIds: ReadonlySet<string>): boolean {
  return expandedIds.has(row.id) || (row.members ?? []).some((id) => expandedIds.has(id));
}
