import { readRegularPrivateFile, writePrivateJsonAtomic } from '../private-state-file.ts';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import {
  clampTerminalDimension,
  createEmptyCell,
  MAX_TERMINAL_DIMENSION,
  mixHex,
  stringToLine,
  type Cell,
  type FullTable,
  type Line,
} from './cell-grid.ts';
import { DEFAULT_DARK_TOKENS, DEFAULT_LIGHT_TOKENS, type TuiThemeTokens } from './themes.ts';
import type { ResultPart, ToolGroup } from './tool-words.ts';
import { drawRowText, groupBeads, isGroupOpen, resultParts, selectionFill, selectTableLink, timePart, type TextPart, type TreeRowText } from './tree-row.ts';
import { getDisplayWidth, truncateDisplay } from './width.ts';

/**
 * Git-graph multi-lane Work Tree layout, Unicode/ASCII glyph sets, foldable bead rows,
 * keyboard focus navigation (`Alt+Up`, `Up/Down`, `Left/Right`, `Enter`, `y`, `Esc`),
 * and atomic fold-state sidecar store, lifted from `main@0793f5bee:terminal-shell/src/{renderer/lane-graph-*,work-tree-*}`.
 */

export type LaneGlyphMode = 'rounded' | 'square' | 'ascii';

export interface LaneGlyphSet {
  readonly vert: string;
  readonly horiz: string;
  readonly branch: string;
  readonly cross: string;
  readonly spawnCorner: string;
  readonly mergeCorner: string;
  readonly openCorner: string;
  readonly closeCorner: string;
  readonly foldedLane: string;
  readonly foldedTurn: string;
  readonly ok: string;
  readonly warn: string;
  readonly fail: string;
  /** The turning mark of a call that runs. */
  readonly running: readonly string[];
  readonly cancel: string;
  readonly bg: string;
  readonly foldClosed: string;
  readonly foldOpen: string;
  readonly focusBar: string;
  readonly answerMark: string;
}

export const LANE_GLYPHS: Readonly<Record<LaneGlyphMode, LaneGlyphSet>> = {
  rounded: {
    vert: '│', horiz: '─', branch: '├', cross: '┼',
    spawnCorner: '╮', mergeCorner: '╯', openCorner: '╭', closeCorner: '╰',
    foldedLane: '◉', foldedTurn: '◆',
    ok: '✓', warn: '!', fail: '✕', running: ['◐', '◓', '◑', '◒'], cancel: '○', bg: '▶',
    foldClosed: '▸', foldOpen: '▾', focusBar: '┃', answerMark: '↳',
  },
  square: {
    vert: '│', horiz: '─', branch: '├', cross: '┼',
    spawnCorner: '┐', mergeCorner: '┘', openCorner: '┌', closeCorner: '└',
    foldedLane: '●', foldedTurn: '◆',
    ok: '✓', warn: '!', fail: '✕', running: ['◐', '◓', '◑', '◒'], cancel: '○', bg: '▶',
    foldClosed: '▸', foldOpen: '▾', focusBar: '┃', answerMark: '↳',
  },
  ascii: {
    vert: '|', horiz: '-', branch: '+', cross: '+',
    spawnCorner: '+', mergeCorner: '+', openCorner: '+', closeCorner: '\\',
    foldedLane: '@', foldedTurn: '#',
    ok: '*', warn: '!', fail: 'x', running: ['|', '/', '-', '\\'], cancel: '.', bg: '>',
    foldClosed: '>', foldOpen: 'v', focusBar: '|', answerMark: '->',
  },
};

export const LANE_PALETTE: readonly string[] = [
  '#58a6ff', '#d2a8ff', '#7ee787', '#ffa657', '#ff7b72', '#79c0ff', '#e3b341', '#f778ba',
];

export type BeadStatus = 'running' | 'ok' | 'warn' | 'error' | 'cancelled' | 'bg';

export type LaneEvent =
  /** `startedAt` while the turn works: its row then shows the time so far. */
  | { readonly kind: 'head'; readonly id: string; readonly label: string; readonly startedAt?: number | undefined }
  | { readonly kind: 'turn'; readonly id: string; readonly label: string; readonly folded?: boolean | undefined }
  | ({ readonly kind: 'row'; readonly id: string; readonly lane: string; readonly label: string } & ProseContent)
  | {
      readonly kind: 'bead';
      readonly id: string;
      readonly lane: string;
      /** The tool in words, as said once the call ended ("Read"), and while it runs ("Reading"). */
      readonly tool: string;
      readonly doing?: string | undefined;
      readonly arg?: string | undefined;
      readonly status: BeadStatus;
      readonly result?: readonly ResultPart[] | undefined;
      readonly startedAt?: number | undefined;
      readonly elapsedMs?: number | undefined;
      /** Calls of one group that succeed one after another share a row, which adds up their counts. */
      readonly group?: ToolGroup | undefined;
      readonly count?: number | undefined;
      /** The calls a shared row stands for. */
      readonly members?: readonly string[] | undefined;
      readonly bodyLines?: readonly string[] | undefined;
      readonly diffSummary?: string | undefined;
      readonly isDiff?: boolean | undefined;
      readonly processId?: string | undefined;
    }
  | { readonly kind: 'spawn'; readonly id: string; readonly parent: string; readonly lane: string; readonly label: string; readonly agentId?: string | undefined; readonly hostNodeId?: string | undefined }
  | { readonly kind: 'folded'; readonly id: string; readonly lane: string; readonly child: string; readonly label: string; readonly agentId?: string | undefined; readonly hostNodeId?: string | undefined }
  | { readonly kind: 'merge'; readonly id: string; readonly lane: string; readonly label?: string | undefined }
  | ({ readonly kind: 'answer'; readonly id: string; readonly label: string } & ProseContent);

/** What the assistant wrote at this point, drawn beside the lanes over as many rows as it needs. */
interface ProseContent {
  readonly markdown?: string | undefined;
  readonly thinking?: string | undefined;
}

export type ProseEvent = Extract<LaneEvent, { kind: 'row' | 'answer' }>;

export interface GutterCell {
  readonly role: 'vert' | 'horiz' | 'branch' | 'cross' | 'spawn' | 'merge' | 'open' | 'close' | 'bead' | 'folded' | 'turn' | 'space';
  readonly color: string;
  /** The lane this piece of line belongs to. */
  readonly lane?: string | undefined;
}

export type GutterRow = GutterCell[];

export interface LaneGraphLayout {
  readonly rows: readonly GutterRow[];
  readonly cont: readonly GutterRow[];
  readonly markCol: readonly (number | undefined)[];
  readonly laneColors: ReadonlyMap<string, string>;
  readonly maxSlots: number;
  readonly gutterWidth: number;
}

interface LaneState {
  readonly id: string;
  readonly parent: string | null;
  readonly slot: number;
  readonly color: string;
  live: boolean;
}

export function gutterWidthForSlots(slots: number): number {
  if (slots <= 1) return 6;
  if (slots <= 4) return 10;
  return slots * 2 + 2;
}

export function detectLaneGlyphMode(env: Readonly<Record<string, string | undefined>> = process.env): LaneGlyphMode {
  if (env['TERM'] === 'dumb') return 'ascii';
  const lang = `${env['LC_ALL'] ?? ''}${env['LC_CTYPE'] ?? ''}${env['LANG'] ?? ''}`.toUpperCase();
  if (lang && !lang.includes('UTF') && (lang.includes('POSIX') || lang === 'C')) return 'ascii';
  return 'rounded';
}

/**
 * Pure multi-lane git-graph layout engine:
 * - Each lane occupies 2 cols (`slot * 2` vertical, `slot * 2 + 1` horizontal bridge).
 * - Lanes never shift horizontally once opened.
 * - Crossings over live lanes render `cross` (`┼`) in the live lane's color.
 */
export function layoutLaneGraph(events: readonly LaneEvent[], palette: readonly string[] = LANE_PALETTE): LaneGraphLayout {
  const lanes = new Map<string, LaneState>();
  const bySlot: Array<LaneState | undefined> = [];
  const laneColors = new Map<string, string>();
  let colorCursor = 0;
  let maxSlots = 1;

  const openLane = (id: string, parent: string | null, minSlot: number): LaneState => {
    const existing = lanes.get(id);
    if (existing) {
      existing.live = true;
      bySlot[existing.slot] = existing;
      return existing;
    }
    let slot = Math.max(0, minSlot);
    while (bySlot[slot]?.live) slot += 1;
    const color = palette[colorCursor % palette.length]!;
    colorCursor += 1;
    const st: LaneState = { id, parent, slot, color, live: true };
    lanes.set(id, st);
    laneColors.set(id, color);
    bySlot[slot] = st;
    if (slot + 1 > maxSlots) maxSlots = slot + 1;
    return st;
  };

  const openAncestor = (lane: LaneState): LaneState | undefined => {
    let cur = lane.parent ? lanes.get(lane.parent) : undefined;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      if (cur.live) return cur;
      seen.add(cur.id);
      cur = cur.parent ? lanes.get(cur.parent) : undefined;
    }
    return undefined;
  };

  const blankRow = (cols: number): GutterRow =>
    Array.from({ length: cols }, () => ({ role: 'space' as const, color: '' }));

  const fillLiveVerts = (row: GutterRow): void => {
    for (let s = 0; s < bySlot.length; s += 1) {
      const st = bySlot[s];
      if (st?.live && s * 2 < row.length) {
        row[s * 2] = { role: 'vert', color: st.color, lane: st.id };
      }
    }
  };

  const drawBridge = (row: GutterRow, fromSlot: number, toSlot: number, { color, id }: LaneState): void => {
    const lo = Math.min(fromSlot, toSlot);
    const hi = Math.max(fromSlot, toSlot);
    for (let col = lo * 2 + 1; col < hi * 2; col += 1) {
      if (col >= row.length) break;
      const existing = row[col]!;
      if (col % 2 === 0 && existing.role === 'vert') {
        row[col] = { ...existing, role: 'cross' };
      } else {
        row[col] = { role: 'horiz', color, lane: id };
      }
    }
  };

  const rows: GutterRow[] = [];
  const cont: GutterRow[] = [];
  const markCol: Array<number | undefined> = [];

  // Pre-pass computes maxSlots cleanly, or grow rows on demand; simple 2-step padding at end keeps slots exact
  for (const ev of events) {
    const curCols = Math.max(2, (maxSlots + 1) * 2);
    const row = blankRow(curCols);
    let mark: number | undefined;

    if (ev.kind === 'head') {
      const spine = openLane('spine', null, 0);
      fillLiveVerts(row);
      row[spine.slot * 2] = { role: 'open', color: spine.color, lane: spine.id };
      row[spine.slot * 2 + 1] = { role: 'horiz', color: spine.color, lane: spine.id };
      mark = spine.slot * 2;
    } else if (ev.kind === 'turn') {
      const spine = openLane('spine', null, 0);
      fillLiveVerts(row);
      row[spine.slot * 2] = { role: 'turn', color: spine.color };
      mark = spine.slot * 2;
    } else if (ev.kind === 'row') {
      const lane = lanes.get(ev.lane) ?? openLane(ev.lane, 'spine', 0);
      fillLiveVerts(row);
      mark = lane.slot * 2;
    } else if (ev.kind === 'bead') {
      const lane = lanes.get(ev.lane) ?? openLane(ev.lane, 'spine', 0);
      fillLiveVerts(row);
      row[lane.slot * 2] = { role: 'bead', color: lane.color, lane: lane.id };
      mark = lane.slot * 2;
    } else if (ev.kind === 'folded') {
      const parent = lanes.get(ev.lane) ?? openLane(ev.lane, 'spine', 0);
      const childColor = laneColors.get(ev.child) ?? palette[colorCursor++ % palette.length]!;
      laneColors.set(ev.child, childColor);
      fillLiveVerts(row);
      row[parent.slot * 2] = { role: 'folded', color: childColor };
      mark = parent.slot * 2;
    } else if (ev.kind === 'spawn') {
      const parent = lanes.get(ev.parent) ?? openLane(ev.parent, null, 0);
      const child = openLane(ev.lane, parent.id, parent.slot + 1);
      const needed = (maxSlots + 1) * 2;
      while (row.length < needed) row.push({ role: 'space', color: '' });
      fillLiveVerts(row);
      row[parent.slot * 2] = { role: 'branch', color: parent.color, lane: parent.id };
      drawBridge(row, parent.slot, child.slot, child);
      row[child.slot * 2] = { role: 'spawn', color: child.color, lane: child.id };
      mark = child.slot * 2;
    } else if (ev.kind === 'merge') {
      const lane = lanes.get(ev.lane);
      fillLiveVerts(row);
      if (lane) {
        const anc = openAncestor(lane);
        if (anc) {
          row[anc.slot * 2] = { role: 'branch', color: anc.color, lane: anc.id };
          drawBridge(row, anc.slot, lane.slot, lane);
          row[lane.slot * 2] = { role: 'merge', color: lane.color, lane: lane.id };
        } else {
          row[lane.slot * 2] = { role: 'close', color: lane.color, lane: lane.id };
        }
        lane.live = false;
        mark = lane.slot * 2;
      }
    } else if (ev.kind === 'answer') {
      const spine = lanes.get('spine') ?? openLane('spine', null, 0);
      fillLiveVerts(row);
      row[spine.slot * 2] = { role: 'close', color: spine.color, lane: spine.id };
      row[spine.slot * 2 + 1] = { role: 'horiz', color: spine.color, lane: spine.id };
      spine.live = false;
      mark = spine.slot * 2;
    }

    const contRow = blankRow(Math.max(row.length, (maxSlots + 1) * 2));
    fillLiveVerts(contRow);
    rows.push(row);
    cont.push(contRow);
    markCol.push(mark);
  }

  const gutterWidth = gutterWidthForSlots(maxSlots);
  const padTo = (r: GutterRow): GutterRow => {
    const copy = r.slice(0, gutterWidth);
    while (copy.length < gutterWidth) copy.push({ role: 'space', color: '' });
    return copy;
  };

  return {
    rows: rows.map(padTo),
    cont: cont.map(padTo),
    markCol,
    laneColors,
    maxSlots,
    gutterWidth,
  };
}

export const BODY_CAP = 12;
export const DIFF_CAP = 40;
export const GUTTER_X = 3;

export interface PaintedWorkTreeBlock {
  readonly id: string;
  readonly kind: 'turn' | 'lane' | 'bead' | 'table';
  readonly startRow: number;
  readonly endRow: number;
  readonly rawContent: string;
  readonly folded?: boolean | undefined;
  readonly agentId?: string | undefined;
  readonly processId?: string | undefined;
  /** The turn or agent this row is part of; `←` on a closed row folds that. */
  readonly ownerId?: string | undefined;
  /** The calls a shared row stands for, and whether they are listed under it. */
  readonly members?: readonly string[] | undefined;
  readonly open?: boolean | undefined;
  /** It failed, or a command it ran did. */
  readonly problem?: boolean | undefined;
  /** What the link under a cut-off table opens. */
  readonly table?: FullTable | undefined;
}

/** A row that changes while nothing new arrives: a running call's mark and time. */
export interface LiveTreeRow {
  readonly row: number;
  readonly draw: (now: number) => Line;
}

export interface PaintWorkTreeOptions {
  readonly events: readonly LaneEvent[];
  readonly width: number;
  readonly expandedIds?: ReadonlySet<string> | undefined;
  readonly foldedIds?: ReadonlySet<string> | undefined;
  readonly unfoldedIds?: ReadonlySet<string> | undefined;
  readonly uncappedIds?: ReadonlySet<string> | undefined;
  readonly focusedId?: string | undefined;
  readonly glyphMode?: LaneGlyphMode | undefined;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
  readonly now?: number | undefined;
  /** Transcript rows (`GUTTER_X` chrome columns, then text) for a prose event, wrapped to `width`. */
  readonly renderProse?: ((ev: ProseEvent, width: number) => readonly Line[]) | undefined;
}

export interface PaintedWorkTree {
  readonly lines: readonly Line[];
  readonly blocks: readonly PaintedWorkTreeBlock[];
  readonly live?: readonly LiveTreeRow[] | undefined;
}

/** How long the running mark stays in each position. */
const RUNNING_FRAME_MS = 200;

function glyphForGutterCell(gc: GutterCell, glyphs: LaneGlyphSet, beadStatus: BeadStatus | undefined, now: number): string {
  switch (gc.role) {
    case 'vert': return glyphs.vert;
    case 'horiz': return glyphs.horiz;
    case 'branch': return glyphs.branch;
    case 'cross': return glyphs.cross;
    case 'spawn': return glyphs.spawnCorner;
    case 'merge': return glyphs.mergeCorner;
    case 'open': return glyphs.openCorner;
    case 'close': return glyphs.closeCorner;
    case 'folded': return glyphs.foldedLane;
    case 'turn': return glyphs.foldedTurn;
    case 'bead':
      if (beadStatus === 'error') return glyphs.fail;
      if (beadStatus === 'warn') return glyphs.warn;
      if (beadStatus === 'cancelled') return glyphs.cancel;
      if (beadStatus === 'bg') return glyphs.bg;
      if (beadStatus === 'running') return glyphs.running[Math.floor(now / RUNNING_FRAME_MS) % glyphs.running.length]!;
      return glyphs.ok;
    default: return ' ';
  }
}

/** A finished call's mark says how it went; a running one keeps its lane's color. */
function beadColor(status: BeadStatus, tokens: TuiThemeTokens): string | undefined {
  switch (status) {
    case 'ok': return tokens.success;
    case 'warn': return tokens.warning;
    case 'error': return tokens.error;
    case 'cancelled': return tokens.textFaint;
    default: return undefined;
  }
}

/** What every row's lane columns are drawn with. */
interface GutterLook {
  readonly glyphs: LaneGlyphSet;
  readonly tokens: TuiThemeTokens;
  /** The selected row's agent and the agents it came from; their lines stand out. */
  readonly litLanes: ReadonlySet<string>;
}

function buildGutterCells(
  gutterRow: GutterRow,
  { glyphs, tokens, litLanes }: GutterLook,
  focused: boolean,
  beadStatus?: BeadStatus,
  now = 0,
): Cell[] {
  const out: Cell[] = [];
  // Col 0..2: focus bar at col 0, 2 spaces padding
  out.push({
    char: focused ? glyphs.focusBar : ' ',
    fg: focused ? tokens.brand : '',
    bg: '',
    bold: focused,
    dim: false,
    underline: false,
    italic: false,
    strikethrough: false,
    chrome: true,
  });
  out.push({ ...createEmptyCell(), chrome: true });
  out.push({ ...createEmptyCell(), chrome: true });

  for (const gc of gutterRow) {
    const lit = gc.lane !== undefined && litLanes.has(gc.lane);
    out.push({
      char: glyphForGutterCell(gc, glyphs, beadStatus, now),
      fg: (gc.role === 'bead' && beadStatus ? beadColor(beadStatus, tokens) : undefined)
        ?? (lit ? mixHex(gc.color, tokens.text, 0.45) : gc.color),
      bg: '',
      bold: lit || gc.role === 'bead' || gc.role === 'folded' || gc.role === 'turn',
      dim: false,
      underline: false,
      italic: false,
      strikethrough: false,
      chrome: true,
    });
  }
  return out;
}

/**
 * Paint a multi-lane Work Tree into typed 2D `Line[]` (`Cell[]`) with chrome-tagged gutters,
 * foldable bead bodies (capped at `BODY_CAP=12` or `DIFF_CAP=40`, expandable with `moreKeys`),
 * semantic diff header chips, and navigable `blocks` index.
 */
export function paintWorkTree(options: PaintWorkTreeOptions): PaintedWorkTree {
  const expandedIds = options.expandedIds ?? new Set<string>();
  const foldedIds = options.foldedIds ?? new Set<string>();
  const glyphs = LANE_GLYPHS[options.glyphMode ?? detectLaneGlyphMode()];
  const width = clampTerminalDimension(options.width, 80, MAX_TERMINAL_DIMENSION, 1);
  const bodyBg = options.isLight ? '#f6f8fa' : '#161b22';

  // Filter out child rows belonging to folded turns or folded spawned lanes BEFORE laying out the graph
  const tokens = options.tokens ?? (options.isLight ? DEFAULT_LIGHT_TOKENS : DEFAULT_DARK_TOKENS);
  const kept: LaneEvent[] = [];
  const hiddenCountsByHeader = new Map<string, number>();
  let activeFoldedTurnId: string | null = null;
  // Folding a whole turn hides its work, never its answer.
  let keepAnswer = false;
  const foldedLanes = new Map<string, string>(); // laneId -> spawnEventId
  for (const ev of options.events) {
    if (ev.kind === 'head' || ev.kind === 'turn') {
      activeFoldedTurnId = null;
      const isTurnFolded = foldedIds.has(ev.id) || (ev.kind === 'turn' && Boolean(ev.folded) && !options.unfoldedIds?.has(ev.id));
      keepAnswer = ev.kind === 'head';
      kept.push(ev.kind === 'head' && isTurnFolded ? { kind: 'turn', id: ev.id, label: ev.label, folded: true } : ev);
      if (isTurnFolded) {
        activeFoldedTurnId = ev.id;
        hiddenCountsByHeader.set(ev.id, 0);
      }
      continue;
    }
    if (activeFoldedTurnId !== null && keepAnswer && ev.kind === 'answer') {
      kept.push(ev);
      continue;
    }
    if (activeFoldedTurnId !== null) {
      hiddenCountsByHeader.set(activeFoldedTurnId, (hiddenCountsByHeader.get(activeFoldedTurnId) ?? 0) + 1);
      continue;
    }
    if (ev.kind === 'spawn') {
      if (foldedLanes.has(ev.parent)) {
        const ownerId = foldedLanes.get(ev.parent)!;
        foldedLanes.set(ev.lane, ownerId);
        hiddenCountsByHeader.set(ownerId, (hiddenCountsByHeader.get(ownerId) ?? 0) + 1);
        continue;
      }
      if (foldedIds.has(ev.id)) {
        kept.push({
          kind: 'folded',
          id: ev.id,
          lane: ev.parent,
          child: ev.lane,
          label: ev.label,
          ...(ev.agentId ? { agentId: ev.agentId } : {}),
          ...(ev.hostNodeId ? { hostNodeId: ev.hostNodeId } : {}),
        });
        foldedLanes.set(ev.lane, ev.id);
        hiddenCountsByHeader.set(ev.id, 0);
      } else {
        kept.push(ev);
      }
      continue;
    }
    if (ev.kind === 'folded' && foldedLanes.has(ev.lane)) {
      const ownerId = foldedLanes.get(ev.lane)!;
      hiddenCountsByHeader.set(ownerId, (hiddenCountsByHeader.get(ownerId) ?? 0) + 1);
      continue;
    }
    if ((ev.kind === 'bead' || ev.kind === 'row' || ev.kind === 'merge') && foldedLanes.has(ev.lane)) {
      const ownerId = foldedLanes.get(ev.lane)!;
      hiddenCountsByHeader.set(ownerId, (hiddenCountsByHeader.get(ownerId) ?? 0) + 1);
      if (ev.kind === 'merge') foldedLanes.delete(ev.lane);
      continue;
    }
    kept.push(ev);
  }
  const visibleEvents = groupBeads(kept, expandedIds);

  const layout = layoutLaneGraph(visibleEvents, [tokens.primary, tokens.secondary, tokens.info, ...LANE_PALETTE.slice(3)]);
  const textCol = GUTTER_X + layout.gutterWidth;
  const textWidth = Math.max(8, width - textCol - 2);
  const lines: Line[] = [];
  const blocks: PaintedWorkTreeBlock[] = [];
  const live: LiveTreeRow[] = [];

  // Where each agent started, and which rows are the selected one's.
  const spawns = new Map<string, { readonly id: string; readonly parent: string }>();
  let headId: string | undefined;
  for (const ev of visibleEvents) {
    if (ev.kind === 'spawn') spawns.set(ev.lane, { id: ev.id, parent: ev.parent });
    if (ev.kind === 'head' || ev.kind === 'turn') headId = ev.id;
  }
  const isSelected = (ev: LaneEvent): boolean => options.focusedId !== undefined && (
    ev.id === options.focusedId
    || (ev.kind === 'bead' && !isGroupOpen(ev, expandedIds) && Boolean(ev.members?.includes(options.focusedId)))
  );
  const litLanes = new Set<string>();
  const selected = visibleEvents.find(isSelected);
  let litLane = selected?.kind === 'bead' || selected?.kind === 'spawn' ? selected.lane : undefined;
  while (litLane !== undefined && spawns.has(litLane) && !litLanes.has(litLane)) {
    litLanes.add(litLane);
    litLane = spawns.get(litLane)!.parent;
  }
  const look: GutterLook = { glyphs, tokens, litLanes };

  const finalizeRow = (row: Line): Line => {
    if (row.length > width) {
      row.length = width;
      if (width > 0 && row[width - 1]!.char !== '' && getDisplayWidth(row[width - 1]!.char) > 1) {
        row[width - 1] = { ...row[width - 1]!, char: ' ' };
      }
    }
    while (row.length < width) row.push(createEmptyCell());
    return row;
  };

  const pushSpacer = (gutter: GutterRow): void => {
    lines.push(finalizeRow(buildGutterCells(gutter, look, false)));
  };
  let spaced = true;

  for (let i = 0; i < visibleEvents.length; i += 1) {
    const ev = visibleEvents[i]!;
    const gRow = layout.rows[i]!;
    const cRow = layout.cont[i]!;

    if ((ev.kind === 'row' || ev.kind === 'answer') && options.renderProse && (ev.markdown ?? ev.thinking) !== undefined) {
      const rows = options.renderProse(ev, width - layout.gutterWidth);
      if (rows.every((row) => row.every((cell) => cell.char.trim() === ''))) continue;
      if (!spaced) pushSpacer(layout.cont[i - 1]!);
      let links = 0;
      rows.forEach((drawn, r) => {
        let row = drawn;
        let focused = false;
        const table = row[0]!.opens;
        if (table) {
          links += 1;
          const id = `table:${ev.id}:${links}`;
          const ownerId = (ev.kind === 'row' ? spawns.get(ev.lane)?.id : undefined) ?? headId;
          focused = options.focusedId === id;
          if (focused) row = selectTableLink(row, glyphs.focusBar, tokens);
          blocks.push({ id, kind: 'table', startRow: lines.length, endRow: lines.length, rawContent: table.markdown, table, ...(ownerId ? { ownerId } : {}) });
        }
        const cells = [...buildGutterCells(r === 0 ? gRow : cRow, look, focused), ...row.slice(GUTTER_X)];
        // Copying joins wrapped rows by what the first cell says.
        const { wrapJoin, verbatim, copyAs } = row[0]!;
        cells[0] = {
          ...cells[0]!,
          ...(wrapJoin !== undefined ? { wrapJoin } : {}),
          ...(verbatim !== undefined ? { verbatim } : {}),
          ...(copyAs !== undefined ? { copyAs } : {}),
        };
        lines.push(finalizeRow(cells));
      });
      spaced = i + 1 < visibleEvents.length;
      if (spaced) pushSpacer(cRow);
      continue;
    }
    spaced = false;
    const isFocused = isSelected(ev);
    const isExpanded = ev.kind === 'bead' ? isGroupOpen(ev, expandedIds) : expandedIds.has(ev.id);
    const isFolded = foldedIds.has(ev.id) || (ev.kind === 'turn' && Boolean(ev.folded) && !options.unfoldedIds?.has(ev.id));
    const hiddenCount = hiddenCountsByHeader.get(ev.id) ?? 0;
    const startRow = lines.length;

    const beadStatus = ev.kind === 'bead' ? ev.status : undefined;

    let blockKind: 'turn' | 'lane' | 'bead' | undefined;
    let rawContent = '';
    let agentId: string | undefined;
    let processId: string | undefined;
    let left: readonly TextPart[];
    let result: readonly TextPart[] | undefined;
    let time: ((now: number) => TextPart) | undefined;
    let enter: string | undefined;
    const hidden: readonly TextPart[] | undefined = isFolded && hiddenCount > 0
      ? [{ text: `${hiddenCount} hidden`, fg: tokens.textFaint }] : undefined;

    if (ev.kind === 'head' || ev.kind === 'turn') {
      blockKind = 'turn';
      const mark = ev.kind === 'head' ? glyphs.foldedTurn : isFolded ? glyphs.foldClosed : glyphs.foldOpen;
      const label = sanitizeDisplayText(ev.label);
      const cut = label.includes(' · ') ? label.indexOf(' · ') : label.length;
      left = [
        { text: `${mark} `, fg: tokens.brand, bold: true, chrome: true },
        { text: label.slice(0, cut), fg: tokens.text },
        { text: label.slice(cut), fg: tokens.textFaint },
      ];
      if (ev.kind === 'head' && ev.startedAt !== undefined) {
        const { startedAt } = ev;
        time = (now) => timePart(now - startedAt, tokens.textFaint);
      }
      result = hidden;
      enter = isFolded ? 'unfold' : 'fold';
      rawContent = label;
    } else if (ev.kind === 'spawn' || ev.kind === 'folded') {
      blockKind = 'lane';
      agentId = ev.agentId;
      const label = `${sanitizeDisplayText(ev.label)}${ev.hostNodeId ? ` [@${sanitizeDisplayText(ev.hostNodeId)}]` : ''}`;
      const lane = ev.kind === 'spawn' ? ev.lane : ev.child;
      left = [
        { text: `${isFolded || ev.kind === 'folded' ? glyphs.foldClosed : glyphs.foldOpen} `, fg: tokens.textFaint, chrome: true },
        { text: label, fg: layout.laneColors.get(lane) ?? tokens.text, bold: true },
      ];
      result = hidden;
      enter = agentId ? 'open' : isFolded ? 'unfold' : 'fold';
      rawContent = label;
    } else if (ev.kind === 'bead') {
      blockKind = 'bead';
      processId = ev.processId;
      const opens = (ev.bodyLines?.length ?? 0) > 0 || ev.members !== undefined;
      const running = ev.status === 'running';
      const name = sanitizeDisplayText(running ? ev.doing ?? ev.tool : ev.tool);
      const arg = ev.arg ? sanitizeDisplayText(ev.arg) : '';
      left = [
        { text: opens ? `${isExpanded ? glyphs.foldOpen : glyphs.foldClosed} ` : '  ', fg: tokens.textFaint, chrome: true },
        { text: arg ? `${name} ` : name, fg: running || isFocused || !arg ? tokens.text : tokens.textMuted, bold: running },
        { text: arg, fg: tokens.text, bold: isFocused },
      ];
      result = resultParts(ev.result ?? [], tokens);
      if (ev.elapsedMs !== undefined) {
        const { elapsedMs } = ev;
        time = () => timePart(elapsedMs, tokens.textFaint);
      } else if (running && ev.startedAt !== undefined) {
        const { startedAt } = ev;
        time = (now) => timePart(now - startedAt, layout.laneColors.get(ev.lane) ?? tokens.text);
      }
      enter = processId ? 'open' : opens ? (isExpanded ? 'close' : 'open') : undefined;
      rawContent = [`${name}${arg ? ` ${arg}` : ''}`, ...(ev.bodyLines ?? []).map((l) => stripAllAnsi(l))].join('\n');
    } else if (ev.kind === 'merge') {
      left = [{ text: ev.label ?? `merged ${ev.lane}`, fg: tokens.textFaint }];
    } else if (ev.kind === 'answer') {
      left = [{ text: `${glyphs.answerMark} ${sanitizeDisplayText(ev.label)}`, fg: tokens.text }];
    } else {
      left = [{ text: ev.label, fg: tokens.text }];
    }

    const draw = (now: number): Line => {
      const prefix = buildGutterCells(gRow, look, isFocused, beadStatus, now);
      if (isFocused) prefix[prefix.length - 1] = { ...prefix.at(-1)!, bg: selectionFill(tokens, 0) };
      const row: TreeRowText = { left, result, time: time?.(now), enter };
      return finalizeRow([...prefix, ...drawRowText(row, Math.max(1, width - textCol), tokens, isFocused)]);
    };
    if (beadStatus === 'running' || (ev.kind === 'head' && ev.startedAt !== undefined)) live.push({ row: lines.length, draw });
    lines.push(draw(options.now ?? 0));

    // Opened bead body inset panel
    if (ev.kind === 'bead' && isExpanded && ev.bodyLines && ev.bodyLines.length > 0) {
      const cap = options.uncappedIds?.has(ev.id) ? ev.bodyLines.length : (ev.isDiff ? DIFF_CAP : BODY_CAP);
      if (ev.diffSummary) {
        const contPrefix = buildGutterCells(cRow, look, isFocused);
        const chip = stringToLine(`  \x1b[38;5;44m${truncateDisplay(sanitizeDisplayText(ev.diffSummary), Math.max(4, textWidth - 4))}\x1b[0m`, { width: textWidth, chrome: true });
        lines.push(finalizeRow([...contPrefix, ...chip]));
      }
      const visible = ev.bodyLines.slice(0, cap);
      for (const bLine of visible) {
        const contPrefix = buildGutterCells(cRow, look, isFocused);
        const insetCells = stringToLine('  ', { width: 2, chrome: true });
        const safeBody = stripAllAnsi(bLine).replace(/[\r\n]+/g, ' ');
        const bodyCells = stringToLine(
          truncateDisplay(safeBody, Math.max(4, textWidth - 4)),
          { width: Math.max(1, textWidth - 2), verbatim: true },
        );
        for (const c of insetCells) {
          if (!c.bg) c.bg = bodyBg;
        }
        for (const c of bodyCells) {
          if (!c.bg) c.bg = bodyBg;
        }
        lines.push(finalizeRow([...contPrefix, ...insetCells, ...bodyCells]));
      }
      if (ev.bodyLines.length > visible.length) {
        const remaining = ev.bodyLines.length - visible.length;
        const contPrefix = buildGutterCells(cRow, look, isFocused);
        const moreCells = stringToLine(`  \x1b[38;5;244m… ${remaining} more (press → to expand all)\x1b[0m`, { width: textWidth, chrome: true });
        lines.push(finalizeRow([...contPrefix, ...moreCells]));
      }
    }

    if (blockKind) {
      const ownLane = ev.kind === 'bead' || ev.kind === 'folded' ? ev.lane : ev.kind === 'spawn' ? ev.parent : undefined;
      const ownerId = ownLane !== undefined ? spawns.get(ownLane)?.id ?? headId : undefined;
      blocks.push({
        id: ev.id,
        kind: blockKind,
        startRow,
        endRow: lines.length - 1,
        rawContent,
        ...(isFolded ? { folded: true } : {}),
        ...(agentId ? { agentId } : {}),
        ...(processId ? { processId } : {}),
        ...(ownerId ? { ownerId } : {}),
        ...(ev.kind === 'bead' && ev.members ? { members: ev.members } : {}),
        ...(ev.kind === 'bead' && isExpanded && enter ? { open: true } : {}),
        ...(beadStatus === 'error' || beadStatus === 'warn' ? { problem: true } : {}),
      });
    }
  }

  return { lines, blocks, live };
}

export interface WorkTreeKeyAction {
  readonly handled: boolean;
  readonly passThrough?: boolean | undefined;
  readonly copyBlock?: PaintedWorkTreeBlock | undefined;
  readonly saveBlock?: PaintedWorkTreeBlock | undefined;
  readonly bookmarkBlock?: PaintedWorkTreeBlock | undefined;
  readonly openAgentId?: string | undefined;
  readonly openProcessId?: string | undefined;
  readonly openTable?: FullTable | undefined;
  readonly scrollToRow?: number | undefined;
  readonly statusNotice?: string | undefined;
}

/**
 * Keyboard focus & fold controller for the Work Tree (`Alt+Up` enters focus; `Up/Down` navigates;
 * `Left/Right` folds/expands/uncaps; `Enter` activates/toggles; `n` goes to the next problem; `y` copies;
 * `s` saves; `b` bookmarks; `Esc` leaves focus; typing any other key leaves focus and passes through to the composer).
 */
export class WorkTreeFocusController {
  private focusedId: string | undefined;
  private revision = 0;
  private readonly expanded = new Set<string>();
  private readonly folded = new Set<string>();
  private readonly unfolded = new Set<string>();
  private readonly uncapped = new Set<string>();

  getRevision(): number {
    return this.revision;
  }

  isFocused(): boolean {
    return this.focusedId !== undefined;
  }

  getFocusedId(): string | undefined {
    return this.focusedId;
  }

  getExpandedIds(): ReadonlySet<string> {
    return this.expanded;
  }

  getFoldedIds(): ReadonlySet<string> {
    return this.folded;
  }

  getUnfoldedIds(): ReadonlySet<string> {
    return this.unfolded;
  }

  getUncappedIds(): ReadonlySet<string> {
    return this.uncapped;
  }

  setFolded(id: string, isFolded: boolean): void {
    if (isFolded) {
      this.folded.add(id);
      this.unfolded.delete(id);
    } else {
      this.folded.delete(id);
      this.unfolded.add(id);
    }
    this.revision += 1;
  }

  resetFolds(): void {
    this.expanded.clear();
    this.folded.clear();
    this.unfolded.clear();
    this.uncapped.clear();
    this.revision += 1;
  }

  enterFocus(blocks: readonly PaintedWorkTreeBlock[], anchorRow?: number): boolean {
    if (blocks.length === 0) return false;
    if (anchorRow !== undefined) {
      const candidate = [...blocks].reverse().find((b) => b.startRow <= anchorRow);
      this.focusedId = (candidate ?? blocks[blocks.length - 1]!).id;
    } else {
      this.focusedId = blocks[blocks.length - 1]!.id;
    }
    this.revision += 1;
    return true;
  }

  /** Select one row; it is the only one selected. */
  select(id: string): void {
    if (this.focusedId === id) return;
    this.focusedId = id;
    this.revision += 1;
  }

  /** The selected row. A read that has since joined others on one row is found there. */
  findFocused(blocks: readonly PaintedWorkTreeBlock[]): PaintedWorkTreeBlock | undefined {
    const id = this.focusedId;
    if (id === undefined) return undefined;
    return blocks.find((b) => b.id === id) ?? blocks.find((b) => b.members?.includes(id));
  }

  private close(block: PaintedWorkTreeBlock): void {
    for (const id of [block.id, ...(block.members ?? [])]) {
      this.expanded.delete(id);
      this.uncapped.delete(id);
    }
    this.focusedId = block.id;
    this.revision += 1;
  }

  leaveFocus(): void {
    if (this.focusedId !== undefined) {
      this.focusedId = undefined;
      this.revision += 1;
    }
  }

  setExpanded(id: string, open: boolean): void {
    if (open) this.expanded.add(id);
    else {
      this.expanded.delete(id);
      this.uncapped.delete(id);
    }
    this.revision += 1;
  }

  handleKey(
    key: { readonly name: string; readonly ctrl?: boolean; readonly alt?: boolean },
    blocks: readonly PaintedWorkTreeBlock[],
  ): WorkTreeKeyAction {
    if (!this.focusedId) {
      if (key.alt && key.name === 'up') {
        const entered = this.enterFocus(blocks);
        const focused = blocks.find((b) => b.id === this.focusedId);
        return { handled: entered, ...(focused ? { scrollToRow: focused.startRow } : {}) };
      }
      return { handled: false };
    }

    if (blocks.length === 0) {
      this.leaveFocus();
      return key.name === 'escape' ? { handled: true } : { handled: false, passThrough: true };
    }

    const current = this.findFocused(blocks);
    const idx = current ? blocks.indexOf(current) : -1;

    if (key.name === 'escape') {
      this.leaveFocus();
      return { handled: true };
    }
    if (key.name === 'up') {
      const next = blocks[Math.max(0, (idx < 0 ? blocks.length - 1 : idx - 1))]!;
      this.focusedId = next.id;
      this.revision += 1;
      return { handled: true, scrollToRow: next.startRow };
    }
    if (key.name === 'down') {
      const next = blocks[Math.min(blocks.length - 1, (idx < 0 ? 0 : idx + 1))]!;
      this.focusedId = next.id;
      this.revision += 1;
      return { handled: true, scrollToRow: next.startRow };
    }
    if (key.name === 'left' && current) {
      if ((current.kind === 'turn' || current.kind === 'lane') && !current.folded) {
        this.setFolded(current.id, true);
      } else if (this.uncapped.has(current.id)) {
        this.uncapped.delete(current.id);
        this.revision += 1;
      } else if (current.open) {
        this.close(current);
      } else if (current.ownerId !== undefined) {
        // Nothing left to close here, so fold what this row is part of.
        this.setFolded(current.ownerId, true);
        this.focusedId = current.ownerId;
        const owner = blocks.find((b) => b.id === current.ownerId);
        return { handled: true, ...(owner ? { scrollToRow: owner.startRow } : {}) };
      }
      return { handled: true };
    }
    if (key.name === 'n' && !key.ctrl && !key.alt) {
      const next = [...blocks.slice(idx + 1), ...blocks.slice(0, idx + 1)].find((b) => b.problem);
      if (!next) return { handled: true, statusNotice: 'Nothing failed here' };
      this.select(next.id);
      return { handled: true, scrollToRow: next.startRow };
    }
    if (current?.table && (key.name === 'return' || key.name === 'right')) {
      return key.name === 'return' ? { handled: true, openTable: current.table } : { handled: true };
    }
    if (key.name === 'right' && current) {
      if (current.kind === 'turn' || current.kind === 'lane') {
        this.setFolded(current.id, false);
      } else if (!this.expanded.has(current.id)) {
        this.expanded.add(current.id);
        this.revision += 1;
      } else {
        this.uncapped.add(current.id);
        this.revision += 1;
      }
      return { handled: true };
    }
    if (key.name === 'return' && current) {
      if (current.agentId) return { handled: true, openAgentId: current.agentId };
      if (current.processId) return { handled: true, openProcessId: current.processId };
      if (current.kind === 'turn' || current.kind === 'lane') {
        const currentlyFolded = current.folded ?? this.folded.has(current.id);
        this.setFolded(current.id, !currentlyFolded);
      } else if (current.open || this.expanded.has(current.id)) {
        this.close(current);
      } else {
        this.expanded.add(current.id);
        this.revision += 1;
      }
      return { handled: true };
    }
    if (key.name === 'y' && !key.ctrl && !key.alt) {
      if (current) return { handled: true, copyBlock: current };
      return {
        handled: true,
        statusNotice: 'Focused Work Tree bead was evicted — press ↑/↓ to select another bead or Esc to exit',
      };
    }
    if (key.name === 's' && !key.ctrl && !key.alt) {
      if (current) return { handled: true, saveBlock: current };
      return {
        handled: true,
        statusNotice: 'Focused Work Tree bead was evicted — press ↑/↓ to select another bead or Esc to exit',
      };
    }
    if (key.name === 'b' && !key.ctrl && !key.alt) {
      if (current) return { handled: true, bookmarkBlock: current };
      return {
        handled: true,
        statusNotice: 'Focused Work Tree bead was evicted — press ↑/↓ to select another bead or Esc to exit',
      };
    }

    // Any other key immediately leaves work-tree focus and passes straight through to the composer
    this.leaveFocus();
    return { handled: false, passThrough: true };
  }
}

export const MAX_FOLD_KEYS = 512;

export interface FoldStoreSnapshot {
  readonly version: 1;
  readonly folds: Record<string, boolean>;
}

/** Atomic sidecar fold-state persistence store bounded to `MAX_FOLD_KEYS`. */
export class WorkTreeFoldStore {
  constructor(readonly filePath: string) {}

  load(): Record<string, boolean> {
    const raw = readRegularPrivateFile(this.filePath, 512 * 1024);
    if (raw === null) return {};
    try {
      const parsed = JSON.parse(raw) as FoldStoreSnapshot;
      if (parsed && parsed.version === 1 && parsed.folds && typeof parsed.folds === 'object') {
        return { ...parsed.folds };
      }
    } catch { /* ignore corrupt sidecar */ }
    return {};
  }

  save(folds: Readonly<Record<string, boolean>>): void {
    const entries = Object.entries(folds).slice(-MAX_FOLD_KEYS);
    const bounded: Record<string, boolean> = {};
    for (const [k, v] of entries) bounded[k] = Boolean(v);
    writePrivateJsonAtomic(this.filePath, `${JSON.stringify({ version: 1, folds: bounded }, null, 2)}\n`, 'fold state');
  }

  /** Load only folds scoped to `sessionId`, preserving other sessions' persisted fold states. */
  loadForSession(sessionId: string): Record<string, boolean> {
    const prefix = `${sessionId}::`;
    const all = this.load();
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(all)) {
      if (k.startsWith(prefix)) out[k.slice(prefix.length)] = Boolean(v);
    }
    return out;
  }

  /** Merge `sessionId`-scoped fold states into the sidecar store without overwriting other sessions. */
  saveForSession(sessionId: string, sessionFolds: Readonly<Record<string, boolean>>): void {
    const prefix = `${sessionId}::`;
    const merged = this.load();
    for (const k of Object.keys(merged)) {
      if (k.startsWith(prefix)) delete merged[k];
    }
    for (const [k, v] of Object.entries(sessionFolds)) {
      merged[`${prefix}${k}`] = Boolean(v);
    }
    this.save(merged);
  }
}
