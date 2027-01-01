import { formatElapsed, openAboutLabel } from '@goodvibes/client-runtime';
import { countOf, type ResultPart, type ToolGroup } from '@goodvibes/client-runtime/tool-call-text';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
import { createEmptyCell, mixHex, stringToLine, type Cell, type FoldedCode, type FullTable, type Line } from './cell-grid.ts';
import type { TuiThemeTokens } from './themes.ts';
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
  readonly tools?: TextPart | undefined;
  readonly cost?: TextPart | undefined;
  readonly time?: TextPart | undefined;
  /** What Enter does on this row, when it is the selected one. */
  readonly enter?: string | undefined;
  /** The same for an arrow key. */
  readonly arrow?: readonly [key: string, does: string] | undefined;
  /** It stands for a file, which is more often saved than copied. */
  readonly isFile?: boolean | undefined;
}

/**
 * Where a turn's columns are, the same on every one of its rows: results start at theirs, the
 * others end at theirs. A column that has no place in a narrow window is missing.
 */
export interface TreeColumns {
  readonly result?: number | undefined;
  readonly tools?: number | undefined;
  readonly cost?: number | undefined;
  readonly time: number;
}

/** Blank columns at the right edge. */
const RIGHT_MARGIN = 2;
/** A name keeps at least this much before the parts right of it are left out. */
const MIN_LEFT = 24;

/** The columns of a turn whose deepest names start at `from`; `full` ones when it has agents or workflows to count for. */
export function placeColumns(width: number, from: number, full: boolean): TreeColumns {
  const time = Math.max(1, width - RIGHT_MARGIN);
  const fits = (result: number): boolean => result >= from + MIN_LEFT;
  if (full && fits(width - 42)) return { result: width - 42, tools: width - 19, cost: width - 11, time };
  if (full && fits(width - 34)) return { result: width - 34, tools: width - 11, time };
  const result = [width - 32, width - 26].find(fits);
  return { ...(result !== undefined ? { result } : {}), time };
}

/** The faint names of the columns, over a turn that has all of them. */
export function drawColumnNames(columns: TreeColumns, width: number, tokens: TuiThemeTokens): Line {
  const row = gap(width);
  const put = (text: string, at: number): void => {
    paint({ text, fg: tokens.borderActive, chrome: true }).forEach((c, i) => { if (row[at + i]) row[at + i] = c; });
  };
  if (columns.result !== undefined) put('result', columns.result);
  if (columns.tools !== undefined) put('tools', columns.tools - 'tools'.length);
  if (columns.cost !== undefined) put('cost', columns.cost - 'cost'.length);
  put('time', columns.time - 'time'.length);
  return row;
}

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

/** A row that is a link, such as the one under a cut-off table, when it is the selected one: marked at the left, with its keys after it. */
function selectLink(line: Line, keys: Parameters<typeof keycaps>[0], focusBar: string, tokens: TuiThemeTokens): Line {
  const end = line.findLastIndex((c) => c.char.trim() !== '') + 1;
  const cells: Line = line.slice(0, end).map((c) => ({
    ...c,
    bold: c.underline,
    fg: c.fg === tokens.textFaint ? tokens.textMuted : c.fg,
  }));
  if (cells[0]) cells[0] = { ...cells[0], char: focusBar, fg: tokens.brand, bold: true };
  const caps = keycaps(keys, tokens);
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

/** A row of a message as the selected one. */
export function selectTextRow(line: Line, focusBar: string, tokens: TuiThemeTokens): Line {
  const { folds, offers, file, about } = line[0] ?? {};
  if (folds) return selectCodeEnd(line, focusBar, tokens);
  if (about) return selectLink(line, [['⏎', 'open']], focusBar, tokens);
  if (file) return selectLink(line, [['⏎', 'open'], ['s', 'save']], focusBar, tokens);
  return selectLink(line, offers ? [['⏎', 'do it']] : [['⏎', 'open'], ['y', 'copy whole table']], focusBar, tokens);
}

/**
 * The block of a row that can be selected: a file of a message, the link under a cut-off table, the end of long code, a way on
 * after a failure, or what a message of the assistant is about.
 */
export function textRowBlock(line: Line, name: string, row: number, ownerId?: string): PaintedWorkTreeBlock | undefined {
  const { opens: table, folds: code, offers, file, about } = line[0] ?? {};
  if (about) return { id: `about:${name}`, kind: 'about', startRow: row, endRow: row, rawContent: about.about.title ?? openAboutLabel(about.about), about: about.about };
  if (file) return { id: `file:${name}`, kind: 'file', startRow: row, endRow: row, rawContent: file.name, file };
  if (offers) return { id: `way:${name}`, kind: 'way', startRow: row, endRow: row, rawContent: offers.reason, offers };
  return table || code ? linkBlock({ table, code }, name, row, ownerId) : undefined;
}

export function linkBlock(
  { table, code }: { readonly table?: FullTable | undefined; readonly code?: FoldedCode | undefined },
  name: string,
  row: number,
  ownerId?: string,
): PaintedWorkTreeBlock {
  return {
    id: `${table ? 'table' : 'code'}:${name}`,
    kind: table ? 'table' : 'code',
    startRow: row,
    endRow: row,
    // Long ones are only put together when somebody copies them.
    get rawContent() { return table?.markdown ?? code?.code ?? ''; },
    ...(table ? { table } : { code }),
    ...(ownerId ? { ownerId } : {}),
  };
}

/**
 * The text of a row from screen column `from` on: the name and argument at the left, and what
 * came of it in the turn's columns. The selected row also names its keys and is filled with the
 * brand colours from its name to the edge.
 */
export function drawRowText(row: TreeRowText, from: number, width: number, columns: TreeColumns, tokens: TuiThemeTokens, selected: boolean): Line {
  const end = columns.time;
  const cells: Line = gap(Math.max(0, width - from));
  const put = (part: readonly Cell[], at: number): void => {
    part.forEach((c, i) => { if (at - from + i >= 0 && at - from + i < cells.length) cells[at - from + i] = c; });
  };
  interface Fact { readonly cells: readonly Cell[]; readonly at: number }
  const facts: Fact[] = [];
  const endAt = (part: TextPart | undefined, column: number | undefined): void => {
    const drawn = part && column !== undefined ? paint(part) : [];
    if (drawn.length > 0 && column! - drawn.length >= from + MIN_LEFT / 2) facts.push({ cells: drawn, at: column! - drawn.length });
  };
  endAt(row.time, columns.time);
  endAt(row.cost, columns.cost);
  endAt(row.tools, columns.tools);
  const start = (): number => Math.min(end + 2, ...facts.map((f) => f.at));
  if (row.result && row.result.length > 0) {
    if (columns.result !== undefined) {
      const drawn = fitParts(row.result, start() - 2 - columns.result);
      if (drawn.length > 0) facts.push({ cells: drawn, at: columns.result });
    } else {
      // No room for a column: right before the time, if that leaves the name enough.
      const drawn = fitParts(row.result, Math.floor((end - from) / 2));
      const at = start() - 2 - drawn.length;
      if (drawn.length > 0 && at >= from + MIN_LEFT) facts.push({ cells: drawn, at });
    }
  }

  let shown: readonly Fact[] = facts;
  let caps: Fact | undefined;
  if (selected) {
    const keys = keycaps([
      ...(row.enter ? [['⏎', row.enter] as const] : []),
      ...(row.arrow ? [row.arrow] : []),
      row.isFile ? ['s', 'save'] : ['y', 'copy'],
    ], tokens);
    const nameEnd = from + row.left.reduce((n, p) => n + getDisplayWidth(sanitizeDisplayText(p.text)) + 1, 0);
    const beside = start() - 2 - keys.length;
    // Between the name and the columns when they fit there, else over the last columns.
    if (facts.length > 0 && beside >= nameEnd + 1) {
      caps = { cells: keys, at: beside };
    } else if (end - keys.length >= from + MIN_LEFT / 2) {
      caps = { cells: keys, at: end - keys.length };
      shown = facts.filter((f) => f.at + f.cells.length + 2 <= caps!.at);
    }
  }
  const right = caps ? [...shown, caps] : shown;
  put(fitParts(row.left, Math.min(end, ...right.map((f) => f.at - 2)) - from), from);
  for (const fact of right) put(fact.cells, fact.at);
  if (!selected) return cells;
  return cells.map((c, i) => (from + i >= end ? c : {
    ...c,
    fg: c.fg === tokens.textFaint || c.fg === tokens.textMuted ? tokens.text : c.fg,
    bg: c.bg || selectionFill(tokens, i / Math.max(1, end - from)),
  }));
}

/** The selected row's fill at `at` of its way from left to right. */
export function selectionFill(tokens: TuiThemeTokens, at: number): string {
  return mixHex(tokens.backgroundPanel, mixHex(tokens.brand, tokens.brandEnd, at), 0.32);
}

export function resultParts(parts: readonly ResultPart[], tokens: TuiThemeTokens, laneColor: string): TextPart[] {
  const colors: Readonly<Record<ResultPart['tone'], string>> = {
    plain: tokens.textFaint,
    good: tokens.success,
    live: laneColor,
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

/** How long the calls took, counting the time several ran at once only once. */
export function timeSpent(calls: readonly Bead[]): number {
  let total = 0;
  let until = 0;
  for (const { startedAt = 0, elapsedMs = 0 } of [...calls].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))) {
    const end = startedAt + elapsedMs;
    total += Math.max(0, end - Math.max(startedAt, until));
    until = Math.max(until, end);
  }
  return total;
}

function groupRow(kind: ToolGroup, members: readonly Bead[]): Bead {
  const times = `${members.length} times`;
  if (kind === 'check') {
    const last = members.at(-1)!;
    return {
      ...last,
      id: `group:${members[0]!.id}`,
      tool: 'Checked',
      doing: 'Checking',
      arg: `background commands ${times}`,
      opensItself: undefined,
      body: undefined,
      output: undefined,
      members: members.map((m) => m.id),
    };
  }
  const args = new Set(members.map((m) => m.arg ?? m.id));
  const [only] = args;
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
    ...(members.some((m) => m.elapsedMs !== undefined) ? { elapsedMs: timeSpent(members) } : {}),
    members: members.map((m) => m.id),
  };
}

/**
 * Put runs of successful reads and searches on one row each, where the first of them was. A run
 * ends at whatever else happens in its lane; calls still running, and ones that failed, keep their
 * own rows without ending it. Opened runs are followed by their calls.
 *
 * Looks at background commands share one row in all of their lane, which says what the last one found.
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
      } else if (ev.status === 'ok' || (ev.group === 'check' && ev.status === 'running')) {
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
      for (const lane of ev.lanes) {
        close(lane);
        close(parents.get(lane) ?? 'spine');
      }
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
