import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createEmptyCell, stringToLine, type Cell, type Line } from './cell-grid.ts';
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
  readonly wait: string;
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
    ok: '✓', warn: '!', fail: '✕', wait: '●', cancel: '○', bg: '▶',
    foldClosed: '▸', foldOpen: '▾', focusBar: '┃', answerMark: '↳',
  },
  square: {
    vert: '│', horiz: '─', branch: '├', cross: '┼',
    spawnCorner: '┐', mergeCorner: '┘', openCorner: '┌', closeCorner: '└',
    foldedLane: '●', foldedTurn: '◆',
    ok: '✓', warn: '!', fail: '✕', wait: '●', cancel: '○', bg: '▶',
    foldClosed: '▸', foldOpen: '▾', focusBar: '┃', answerMark: '↳',
  },
  ascii: {
    vert: '|', horiz: '-', branch: '+', cross: '+',
    spawnCorner: '+', mergeCorner: '+', openCorner: '+', closeCorner: '\\',
    foldedLane: '@', foldedTurn: '#',
    ok: '*', warn: '!', fail: 'x', wait: '?', cancel: '.', bg: '>',
    foldClosed: '>', foldOpen: 'v', focusBar: '|', answerMark: '->',
  },
};

export const LANE_PALETTE: readonly string[] = [
  '#58a6ff', '#d2a8ff', '#7ee787', '#ffa657', '#ff7b72', '#79c0ff', '#e3b341', '#f778ba',
];

export type BeadStatus = 'running' | 'ok' | 'warn' | 'error' | 'cancelled' | 'bg';

export type LaneEvent =
  | { readonly kind: 'head'; readonly id: string; readonly label: string }
  | { readonly kind: 'turn'; readonly id: string; readonly label: string; readonly folded?: boolean | undefined }
  | { readonly kind: 'row'; readonly id: string; readonly lane: string; readonly label: string }
  | {
      readonly kind: 'bead';
      readonly id: string;
      readonly lane: string;
      readonly tool: string;
      readonly arg?: string | undefined;
      readonly status: BeadStatus;
      readonly summary?: string | undefined;
      readonly elapsedMs?: number | undefined;
      readonly bodyLines?: readonly string[] | undefined;
      readonly diffSummary?: string | undefined;
      readonly isDiff?: boolean | undefined;
      readonly processId?: string | undefined;
    }
  | { readonly kind: 'spawn'; readonly id: string; readonly parent: string; readonly lane: string; readonly label: string; readonly agentId?: string | undefined }
  | { readonly kind: 'folded'; readonly id: string; readonly lane: string; readonly child: string; readonly label: string; readonly agentId?: string | undefined }
  | { readonly kind: 'merge'; readonly id: string; readonly lane: string; readonly label?: string | undefined }
  | { readonly kind: 'answer'; readonly id: string; readonly label: string };

export interface GutterCell {
  readonly role: 'vert' | 'horiz' | 'branch' | 'cross' | 'spawn' | 'merge' | 'open' | 'close' | 'bead' | 'folded' | 'turn' | 'space';
  readonly color: string;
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
        row[s * 2] = { role: 'vert', color: st.color };
      }
    }
  };

  const drawBridge = (row: GutterRow, fromSlot: number, toSlot: number, color: string): void => {
    const lo = Math.min(fromSlot, toSlot);
    const hi = Math.max(fromSlot, toSlot);
    for (let col = lo * 2 + 1; col < hi * 2; col += 1) {
      if (col >= row.length) break;
      const existing = row[col]!;
      if (col % 2 === 0 && existing.role === 'vert') {
        row[col] = { role: 'cross', color: existing.color };
      } else {
        row[col] = { role: 'horiz', color };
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
      row[spine.slot * 2] = { role: 'open', color: spine.color };
      row[spine.slot * 2 + 1] = { role: 'horiz', color: spine.color };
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
      row[lane.slot * 2] = { role: 'bead', color: lane.color };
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
      row[parent.slot * 2] = { role: 'branch', color: parent.color };
      drawBridge(row, parent.slot, child.slot, child.color);
      row[child.slot * 2] = { role: 'spawn', color: child.color };
      mark = child.slot * 2;
    } else if (ev.kind === 'merge') {
      const lane = lanes.get(ev.lane);
      fillLiveVerts(row);
      if (lane) {
        const anc = openAncestor(lane);
        if (anc) {
          row[anc.slot * 2] = { role: 'branch', color: anc.color };
          drawBridge(row, anc.slot, lane.slot, lane.color);
          row[lane.slot * 2] = { role: 'merge', color: lane.color };
        } else {
          row[lane.slot * 2] = { role: 'close', color: lane.color };
        }
        lane.live = false;
        mark = lane.slot * 2;
      }
    } else if (ev.kind === 'answer') {
      const spine = lanes.get('spine') ?? openLane('spine', null, 0);
      fillLiveVerts(row);
      row[spine.slot * 2] = { role: 'close', color: spine.color };
      row[spine.slot * 2 + 1] = { role: 'horiz', color: spine.color };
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
  readonly kind: 'turn' | 'lane' | 'bead';
  readonly startRow: number;
  readonly endRow: number;
  readonly rawContent: string;
  readonly agentId?: string | undefined;
  readonly processId?: string | undefined;
}

export interface PaintedWorkTree {
  readonly lines: readonly Line[];
  readonly blocks: readonly PaintedWorkTreeBlock[];
}

function glyphForGutterCell(gc: GutterCell, glyphs: LaneGlyphSet, beadStatus?: BeadStatus): string {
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
      if (beadStatus === 'running') return glyphs.wait;
      return glyphs.ok;
    default: return ' ';
  }
}

function buildGutterCells(
  gutterRow: GutterRow,
  glyphs: LaneGlyphSet,
  focused: boolean,
  beadStatus?: BeadStatus,
): Cell[] {
  const out: Cell[] = [];
  // Col 0..2: focus bar at col 0, 2 spaces padding
  out.push({
    char: focused ? glyphs.focusBar : ' ',
    fg: focused ? '#58a6ff' : '',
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
    out.push({
      char: glyphForGutterCell(gc, glyphs, beadStatus),
      fg: gc.color,
      bg: '',
      bold: gc.role === 'bead' || gc.role === 'folded' || gc.role === 'turn',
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
export function paintWorkTree(options: {
  readonly events: readonly LaneEvent[];
  readonly width: number;
  readonly expandedIds?: ReadonlySet<string> | undefined;
  readonly uncappedIds?: ReadonlySet<string> | undefined;
  readonly focusedId?: string | undefined;
  readonly glyphMode?: LaneGlyphMode | undefined;
}): PaintedWorkTree {
  const expandedIds = options.expandedIds ?? new Set<string>();
  const glyphs = LANE_GLYPHS[options.glyphMode ?? detectLaneGlyphMode()];
  const width = Math.max(32, options.width);
  const layout = layoutLaneGraph(options.events);
  const textCol = GUTTER_X + layout.gutterWidth;
  const textWidth = Math.max(12, width - textCol - 2);
  const lines: Line[] = [];
  const blocks: PaintedWorkTreeBlock[] = [];

  for (let i = 0; i < options.events.length; i += 1) {
    const ev = options.events[i]!;
    const gRow = layout.rows[i]!;
    const cRow = layout.cont[i]!;
    const isFocused = options.focusedId === ev.id;
    const isExpanded = expandedIds.has(ev.id);
    const startRow = lines.length;

    const beadStatus = ev.kind === 'bead' ? ev.status : undefined;
    const prefix = buildGutterCells(gRow, glyphs, isFocused, beadStatus);

    let titleText = '';
    let rightText = '';
    let blockKind: 'turn' | 'lane' | 'bead' | undefined;
    let rawContent = '';
    let agentId: string | undefined;
    let processId: string | undefined;

    if (ev.kind === 'head' || ev.kind === 'turn') {
      blockKind = 'turn';
      const foldMark = ev.kind === 'turn' ? `${ev.folded ? glyphs.foldClosed : glyphs.foldOpen} ` : '';
      titleText = `${foldMark}${ev.label}`;
      rawContent = ev.label;
    } else if (ev.kind === 'spawn' || ev.kind === 'folded') {
      blockKind = 'lane';
      agentId = ev.agentId;
      titleText = `${isExpanded ? glyphs.foldOpen : glyphs.foldClosed} ${ev.label}`;
      rawContent = ev.label;
    } else if (ev.kind === 'bead') {
      blockKind = 'bead';
      processId = ev.processId;
      const hasBody = (ev.bodyLines?.length ?? 0) > 0;
      const foldMark = hasBody ? `${isExpanded ? glyphs.foldOpen : glyphs.foldClosed} ` : '  ';
      titleText = `${foldMark}${ev.tool}${ev.arg ? ` ${ev.arg}` : ''}`;
      const bits: string[] = [];
      if (ev.summary) bits.push(ev.summary);
      if (ev.elapsedMs !== undefined) bits.push(`${ev.elapsedMs}ms`);
      rightText = bits.join('  ');
      rawContent = [titleText.trim(), ...(ev.bodyLines ?? [])].join('\n');
    } else if (ev.kind === 'merge') {
      titleText = ev.label ?? `merged ${ev.lane}`;
      rawContent = titleText;
    } else if (ev.kind === 'answer') {
      titleText = `${glyphs.answerMark} ${ev.label}`;
      rawContent = ev.label;
    } else {
      titleText = ev.label;
      rawContent = ev.label;
    }

    const rightWidth = getDisplayWidth(rightText);
    const leftMax = rightText ? Math.max(8, textWidth - rightWidth - 2) : textWidth;
    const leftTrimmed = truncateDisplay(titleText, leftMax);
    const gap = rightText ? Math.max(1, textWidth - getDisplayWidth(leftTrimmed) - rightWidth) : 0;
    const contentLine = stringToLine(
      `${leftTrimmed}${rightText ? `${' '.repeat(gap)}\x1b[38;5;244m${rightText}\x1b[0m` : ''}`,
      { width: textWidth },
    );
    const fullRow: Line = [...prefix, ...contentLine];
    while (fullRow.length < width) fullRow.push(createEmptyCell());
    lines.push(fullRow);

    // Opened bead body inset panel
    if (ev.kind === 'bead' && isExpanded && ev.bodyLines && ev.bodyLines.length > 0) {
      const cap = options.uncappedIds?.has(ev.id) ? ev.bodyLines.length : (ev.isDiff ? DIFF_CAP : BODY_CAP);
      if (ev.diffSummary) {
        const contPrefix = buildGutterCells(cRow, glyphs, isFocused);
        const chip = stringToLine(`  \x1b[38;5;44m${truncateDisplay(ev.diffSummary, textWidth - 4)}\x1b[0m`, { width: textWidth, chrome: true });
        const chipRow: Line = [...contPrefix, ...chip];
        while (chipRow.length < width) chipRow.push(createEmptyCell());
        lines.push(chipRow);
      }
      const visible = ev.bodyLines.slice(0, cap);
      for (const bLine of visible) {
        const contPrefix = buildGutterCells(cRow, glyphs, isFocused);
        const bodyCells = stringToLine(`  ${truncateDisplay(bLine, textWidth - 4)}`, { width: textWidth, verbatim: true });
        for (const c of bodyCells) {
          if (!c.bg) c.bg = '#161b22';
        }
        const row: Line = [...contPrefix, ...bodyCells];
        while (row.length < width) row.push(createEmptyCell());
        lines.push(row);
      }
      if (ev.bodyLines.length > visible.length) {
        const remaining = ev.bodyLines.length - visible.length;
        const contPrefix = buildGutterCells(cRow, glyphs, isFocused);
        const moreCells = stringToLine(`  \x1b[38;5;244m… ${remaining} more (press → to expand all)\x1b[0m`, { width: textWidth, chrome: true });
        const row: Line = [...contPrefix, ...moreCells];
        while (row.length < width) row.push(createEmptyCell());
        lines.push(row);
      }
    }

    if (blockKind) {
      blocks.push({
        id: ev.id,
        kind: blockKind,
        startRow,
        endRow: lines.length - 1,
        rawContent,
        ...(agentId ? { agentId } : {}),
        ...(processId ? { processId } : {}),
      });
    }
  }

  return { lines, blocks };
}

export interface WorkTreeKeyAction {
  readonly handled: boolean;
  readonly passThrough?: boolean | undefined;
  readonly copyBlock?: PaintedWorkTreeBlock | undefined;
  readonly openAgentId?: string | undefined;
  readonly openProcessId?: string | undefined;
  readonly scrollToRow?: number | undefined;
}

/**
 * Keyboard focus & fold controller for the Work Tree (`Alt+Up` enters focus; `Up/Down` navigates;
 * `Left/Right` folds/expands/uncaps; `Enter` activates/toggles; `y` copies; `Esc` leaves focus;
 * typing any other key leaves focus and passes through to the composer).
 */
export class WorkTreeFocusController {
  private focusedId: string | undefined;
  private readonly expanded = new Set<string>();
  private readonly uncapped = new Set<string>();

  isFocused(): boolean {
    return this.focusedId !== undefined;
  }

  getFocusedId(): string | undefined {
    return this.focusedId;
  }

  getExpandedIds(): ReadonlySet<string> {
    return this.expanded;
  }

  getUncappedIds(): ReadonlySet<string> {
    return this.uncapped;
  }

  enterFocus(blocks: readonly PaintedWorkTreeBlock[], anchorRow?: number): boolean {
    if (blocks.length === 0) return false;
    if (anchorRow !== undefined) {
      const candidate = [...blocks].reverse().find((b) => b.startRow <= anchorRow);
      this.focusedId = (candidate ?? blocks[blocks.length - 1]!).id;
    } else {
      this.focusedId = blocks[blocks.length - 1]!.id;
    }
    return true;
  }

  leaveFocus(): void {
    this.focusedId = undefined;
  }

  setExpanded(id: string, open: boolean): void {
    if (open) this.expanded.add(id);
    else {
      this.expanded.delete(id);
      this.uncapped.delete(id);
    }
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

    const idx = blocks.findIndex((b) => b.id === this.focusedId);
    const current = idx >= 0 ? blocks[idx] : undefined;

    if (key.name === 'escape') {
      this.leaveFocus();
      return { handled: true };
    }
    if (key.name === 'up') {
      if (blocks.length === 0) return { handled: true };
      const next = blocks[Math.max(0, (idx < 0 ? blocks.length - 1 : idx - 1))]!;
      this.focusedId = next.id;
      return { handled: true, scrollToRow: next.startRow };
    }
    if (key.name === 'down') {
      if (blocks.length === 0) return { handled: true };
      const next = blocks[Math.min(blocks.length - 1, (idx < 0 ? 0 : idx + 1))]!;
      this.focusedId = next.id;
      return { handled: true, scrollToRow: next.startRow };
    }
    if (key.name === 'left' && current) {
      if (this.uncapped.has(current.id)) {
        this.uncapped.delete(current.id);
      } else {
        this.expanded.delete(current.id);
      }
      return { handled: true };
    }
    if (key.name === 'right' && current) {
      if (!this.expanded.has(current.id)) {
        this.expanded.add(current.id);
      } else {
        this.uncapped.add(current.id);
      }
      return { handled: true };
    }
    if (key.name === 'return' && current) {
      if (current.agentId) return { handled: true, openAgentId: current.agentId };
      if (current.processId) return { handled: true, openProcessId: current.processId };
      if (this.expanded.has(current.id)) {
        this.expanded.delete(current.id);
        this.uncapped.delete(current.id);
      } else {
        this.expanded.add(current.id);
      }
      return { handled: true };
    }
    if (key.name === 'y' && !key.ctrl && !key.alt && current) {
      return { handled: true, copyBlock: current };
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
    if (!existsSync(this.filePath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as FoldStoreSnapshot;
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
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, folds: bounded }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }
}
