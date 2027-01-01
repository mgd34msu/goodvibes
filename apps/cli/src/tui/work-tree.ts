import { dirname } from 'node:path';
import type { KeptOfChat } from '@goodvibes/client-runtime';
import { costText, type AssistantAbout, type Cost, type ProgramServerRef, type ToolOutputInfo } from '@goodvibes/contracts';
import { inTurn, NOTHING_TO_DO, privateFile, type Steps } from '../async-file-writer.ts';
import { readPrivateJson, whyNotReadable, type PrivateJson } from '../private-state-file.ts';
import type { UnansweredMessage } from '../send-message.ts';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
import {
  clampTerminalDimension,
  createEmptyCell,
  MAX_TERMINAL_DIMENSION,
  mixHex,
  type Cell,
  type FoldedCode,
  type FullTable,
  type Line,
  type MessageFile,
  type OfferedWay,
} from './cell-grid.ts';
import { paintToolBody, type PaintedBody, type ToolBody } from './code-rows.ts';
import { isRowGroup, type RowGroup } from './row-group.ts';
import type { SyntaxHighlighter } from './syntax-highlighter.ts';
import { DEFAULT_DARK_TOKENS, DEFAULT_LIGHT_TOKENS, type TuiThemeTokens } from './themes.ts';
import { countOf, formatCost, type ResultPart, type ToolGroup } from '@goodvibes/client-runtime/tool-call-text';
import type { Place } from './transcript-rows.ts';
import {
  drawColumnNames,
  drawRowText,
  groupBeads,
  isGroupOpen,
  placeColumns,
  resultParts,
  selectionFill,
  selectTextRow,
  textRowBlock,
  timePart,
  timeSpent,
  type TextPart,
  type TreeRowText,
} from './tree-row.ts';
import { getDisplayWidth, truncateDisplay } from './width.ts';

/**
 * Git-graph multi-lane Work Tree layout, Unicode/ASCII glyph sets, foldable bead rows,
 * keyboard focus navigation (`Alt+Up`, `Up/Down`, `Left/Right`, `Enter`, `y`, `Esc`),
 * and atomic fold-state sidecar store.
 */

export type LaneGlyphMode = 'rounded' | 'square' | 'ascii';

export interface LaneGlyphSet {
  readonly vert: string;
  readonly horiz: string;
  readonly branch: string;
  readonly cross: string;
  /** A lane that ends on the line of others that end with it. */
  readonly join: string;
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
}

export const LANE_GLYPHS: Readonly<Record<LaneGlyphMode, LaneGlyphSet>> = {
  rounded: {
    vert: '│', horiz: '─', branch: '├', cross: '┼', join: '┴',
    spawnCorner: '╮', mergeCorner: '╯', openCorner: '╭', closeCorner: '╰',
    foldedLane: '◉', foldedTurn: '◆',
    ok: '✓', warn: '!', fail: '✕', running: ['◐', '◓', '◑', '◒'], cancel: '○', bg: '▶',
    foldClosed: '▸', foldOpen: '▾', focusBar: '┃',
  },
  square: {
    vert: '│', horiz: '─', branch: '├', cross: '┼', join: '┴',
    spawnCorner: '┐', mergeCorner: '┘', openCorner: '┌', closeCorner: '└',
    foldedLane: '●', foldedTurn: '◆',
    ok: '✓', warn: '!', fail: '✕', running: ['◐', '◓', '◑', '◒'], cancel: '○', bg: '▶',
    foldClosed: '▸', foldOpen: '▾', focusBar: '┃',
  },
  ascii: {
    vert: '|', horiz: '-', branch: '+', cross: '+', join: '+',
    spawnCorner: '+', mergeCorner: '+', openCorner: '+', closeCorner: '\\',
    foldedLane: '@', foldedTurn: '#',
    ok: '*', warn: '!', fail: 'x', running: ['|', '/', '-', '\\'], cancel: '.', bg: '>',
    foldClosed: '>', foldOpen: 'v', focusBar: '|',
  },
};

export const LANE_PALETTE: readonly string[] = [
  '#58a6ff', '#d2a8ff', '#7ee787', '#ffa657', '#ff7b72', '#79c0ff', '#e3b341', '#f778ba',
];

/** The lanes after the theme's own four colors, dark enough to read on a light background. */
const LIGHT_LANES: readonly string[] = ['#bc4c00', '#1b7c83', '#7d4e00', '#bf3989'];

/** A tool call's kept output, by the call it belongs to. */
export interface ToolOutputSource {
  readonly sessionId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly info: ToolOutputInfo;
  /** Why the call failed, when it did. */
  readonly error: string;
  /** It is the steps of a plan. */
  readonly plan?: boolean | undefined;
}

export type BeadStatus = 'running' | 'ok' | 'warn' | 'error' | 'cancelled' | 'bg' | 'waiting';

/** What a row says in the turn's columns. */
export interface RowFacts {
  readonly result?: readonly ResultPart[] | undefined;
  readonly tools?: number | undefined;
  readonly costUsd?: Cost['costUsd'];
  readonly costIs?: Cost['costIs'];
  /** Without `elapsedMs` it is still going on, and the time counts from here. */
  readonly startedAt?: number | undefined;
  readonly elapsedMs?: number | undefined;
}

/** An agent, a workflow or a workflow step on a lane of its own. */
interface LaneName extends RowFacts {
  readonly id: string;
  readonly label: string;
  /** What an agent was asked to do, or the machine a workflow step runs on. */
  readonly note?: string | undefined;
  /** What it does now, or why it failed. That stands there instead until the rows of its work say it. */
  readonly closedNote?: string | undefined;
  /** The session it works in, which opens from its row. */
  readonly agentId?: string | undefined;
  readonly problem?: boolean | undefined;
  /** It takes one row until it is opened: the work of an agent belongs to the agent's own chat. */
  readonly foldsItself?: boolean | undefined;
  /** So many of the events after it are its own work, and the rest of its lane are the steps that wait for it. Only its work is put away. */
  readonly ownEvents?: number | undefined;
  readonly isWorkAway?: boolean | undefined;
}

export type LaneEvent =
  | ({ readonly kind: 'head'; readonly id: string; readonly label: string; readonly folded?: boolean | undefined } & RowFacts)
  /** `body` for text of its own, such as why an agent failed. */
  | ({ readonly kind: 'row'; readonly id: string; readonly lane: string; readonly label: string; readonly body?: ToolBody | undefined } & ProseContent)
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
      /** It stands for steps that were put away, which show again when it is opened. */
      readonly isPutAway?: boolean | undefined;
      /** The agent it says something of, which opens from it. */
      readonly agentId?: string | undefined;
      /** What it shows when opened. */
      readonly body?: ToolBody | undefined;
      /** Where to fetch that from, when only the start of it is known here. */
      readonly output?: ToolOutputSource | undefined;
      /** It opens without being asked: a change to a file, or a failure. */
      readonly opensItself?: boolean | undefined;
      /** It has no mark on its lane: thinking that ended. */
      readonly unmarked?: boolean | undefined;
      readonly processId?: string | undefined;
      /** The MCP server that this row says needs a sign-in. */
      readonly server?: ProgramServerRef | undefined;
      /** The file this row stands for. */
      readonly file?: MessageFile | undefined;
      /** It used a page in the browser. */
      readonly isInBrowser?: boolean | undefined;
    }
  | ({ readonly kind: 'spawn'; readonly parent: string; readonly lane: string } & LaneName)
  /** A lane drawn as one row of its parent. */
  | ({ readonly kind: 'folded'; readonly lane: string; readonly child: string } & LaneName)
  /** Lanes with the same parent that end here together. */
  | { readonly kind: 'merge'; readonly id: string; readonly lanes: readonly string[] }
  | ({ readonly kind: 'answer'; readonly id: string; readonly label: string } & ProseContent);

/** What the assistant wrote at this point, drawn beside the lanes over as many rows as it needs. */
interface ProseContent {
  readonly markdown?: string | undefined;
}

export type ProseEvent = Extract<LaneEvent, { kind: 'row' | 'answer' }>;

export interface GutterCell {
  readonly role: 'vert' | 'horiz' | 'branch' | 'cross' | 'join' | 'spawn' | 'merge' | 'open' | 'close' | 'bead' | 'folded' | 'turn' | 'space';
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

/** The last event that has to do with each lane, or with a lane started from it. */
function lastOnLanes(events: readonly LaneEvent[]): ReadonlyMap<string, number> {
  const parents = new Map<string, string>();
  const last = new Map<string, number>();
  events.forEach((ev, i) => {
    if (ev.kind === 'spawn') parents.set(ev.lane, ev.parent);
    const on = ev.kind === 'merge' ? ev.lanes : ev.kind === 'spawn' || ev.kind === 'folded' || ev.kind === 'bead' || ev.kind === 'row' ? [ev.lane] : [];
    for (const lane of on) for (let id: string | undefined = lane; id !== undefined && last.get(id) !== i; id = parents.get(id)) last.set(id, i);
  });
  return last;
}

/**
 * Pure multi-lane git-graph layout engine:
 * - Each lane occupies 2 cols (`slot * 2` vertical, `slot * 2 + 1` horizontal bridge).
 * - Lanes never shift horizontally once opened.
 * - Crossings over live lanes render `cross` (`┼`) in the live lane's color.
 * - A lane that nothing ends stops at its last row, so that no line runs on beside what comes after it.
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
      if (col % 2 === 0 && (existing.role === 'vert' || existing.role === 'cross')) {
        row[col] = { ...existing, role: 'cross' };
      } else {
        row[col] = { role: 'horiz', color, lane: id };
      }
    }
  };

  const rows: GutterRow[] = [];
  const cont: GutterRow[] = [];
  const markCol: Array<number | undefined> = [];

  const last = lastOnLanes(events);
  // Pre-pass computes maxSlots cleanly, or grow rows on demand; simple 2-step padding at end keeps slots exact
  for (const [at, ev] of events.entries()) {
    const curCols = Math.max(2, (maxSlots + 1) * 2);
    const row = blankRow(curCols);
    let mark: number | undefined;

    if (ev.kind === 'head' && ev.folded) {
      // Its work is put away, so there is no line for its answer to end.
      const color = palette[0]!;
      laneColors.set('spine', color);
      row[0] = { role: 'turn', color };
      mark = 0;
    } else if (ev.kind === 'head') {
      const spine = openLane('spine', null, 0);
      fillLiveVerts(row);
      row[spine.slot * 2] = { role: 'open', color: spine.color, lane: spine.id };
      row[spine.slot * 2 + 1] = { role: 'horiz', color: spine.color, lane: spine.id };
      mark = spine.slot * 2;
    } else if (ev.kind === 'row' || (ev.kind === 'bead' && ev.unmarked)) {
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
      fillLiveVerts(row);
      const ending = ev.lanes
        .flatMap((id) => { const lane = lanes.get(id); return lane?.live ? [lane] : []; })
        .sort((a, b) => b.slot - a.slot);
      ending.forEach((lane, i) => {
        const anc = openAncestor(lane);
        if (anc) {
          row[anc.slot * 2] = { role: 'branch', color: anc.color, lane: anc.id };
          drawBridge(row, anc.slot, lane.slot, lane);
          row[lane.slot * 2] = { role: i === 0 ? 'merge' : 'join', color: lane.color, lane: lane.id };
        } else {
          row[lane.slot * 2] = { role: 'close', color: lane.color, lane: lane.id };
        }
      });
      for (const lane of ending) lane.live = false;
      if (ending[0]) mark = ending[0].slot * 2;
    } else if (ev.kind === 'answer') {
      const spine = lanes.get('spine');
      fillLiveVerts(row);
      if (spine) {
        row[spine.slot * 2] = { role: 'close', color: spine.color, lane: spine.id };
        row[spine.slot * 2 + 1] = { role: 'horiz', color: spine.color, lane: spine.id };
        spine.live = false;
        mark = spine.slot * 2;
      }
    }

    for (const lane of lanes.values()) if (lane.live && lane.id !== 'spine' && last.get(lane.id) === at) lane.live = false;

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

export const GUTTER_X = 3;

/** Said below the chat when a row was selected, as long as one is. */
export const TREE_KEYS_HINT = 'Row selected · ↑↓ move · ←→ fold · n next problem · s save · b bookmark · esc back';
const SHORT_TREE_KEYS_HINTS = [
  'Selected · ↑↓ move · ←→ fold · n problem · s save · b bookmark · esc back',
  '↑↓ ←→ · n problem · s save · b bookmark · esc back',
  'n problem · s save · b mark · esc',
  's save · b mark · esc',
];

/** The hint as it fits into one line. With a second one, the chat would move up, and the next click would miss the selected row. */
export const treeKeysHint = (width: number): string =>
  [TREE_KEYS_HINT, ...SHORT_TREE_KEYS_HINTS].find((hint) => getDisplayWidth(hint) <= width) ?? truncateDisplay(SHORT_TREE_KEYS_HINTS.at(-1)!, width);

export interface PaintedWorkTreeBlock {
  readonly id: string;
  readonly kind: 'turn' | 'lane' | 'bead' | 'table' | 'code' | 'way' | 'file' | 'about';
  readonly startRow: number;
  readonly endRow: number;
  /** What copying it gives. A tool call only has its name here; what it gave back may have to be fetched. */
  readonly rawContent: string;
  readonly folded?: boolean | undefined;
  readonly agentId?: string | undefined;
  readonly processId?: string | undefined;
  readonly server?: ProgramServerRef | undefined;
  readonly file?: MessageFile | undefined;
  /** What a message of the assistant is about. */
  readonly about?: AssistantAbout | undefined;
  /** The turn or agent this row is part of; `←` on a closed row folds that. */
  readonly ownerId?: string | undefined;
  /** The calls a shared row stands for, and whether they are listed under it. */
  readonly members?: readonly string[] | undefined;
  readonly open?: boolean | undefined;
  /** The shared row that this call is listed under. */
  readonly listedUnder?: string | undefined;
  /** The steps in a row in the main lane that this one is among; `←` on a closed row puts them away. */
  readonly section?: string | undefined;
  readonly isPutAway?: boolean | undefined;
  /** Of what is on its lane, only its own work is put away. */
  readonly isWorkAway?: boolean | undefined;
  /** It failed, or a command it ran did. */
  readonly problem?: boolean | undefined;
  /** What the link under a cut-off table opens. */
  readonly table?: FullTable | undefined;
  /** The long code in a reply that this row ends. */
  readonly code?: FoldedCode | undefined;
  /** What this row under a failed reply does about it. */
  readonly offers?: OfferedWay | undefined;
  readonly opensItself?: boolean | undefined;
  /** The row that says how much of an opened call is not shown. */
  readonly moreRow?: number | undefined;
  /** The column of the mark that opens and closes an agent or a workflow at the first click. */
  readonly foldMark?: number | undefined;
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
  readonly themeKey?: string | undefined;
  readonly terminalBg?: string | undefined;
  readonly highlighter?: SyntaxHighlighter | undefined;
  /** What an opened call shows, or undefined while that is still being fetched. */
  readonly bodyOf?: ((bead: Extract<LaneEvent, { kind: 'bead' }>) => ToolBody | undefined) | undefined;
  readonly now?: number | undefined;
  /** Transcript rows (`GUTTER_X` chrome columns, then text) for a prose event, wrapped to `width`. */
  readonly renderProse?: ((ev: ProseEvent, width: number) => readonly TreeRow[]) | undefined;
}

/** A row of a turn, or a group of them that is drawn when it comes on the screen. */
export type TreeRow = Line | RowGroup;

export interface PaintedWorkTree {
  readonly lines: readonly TreeRow[];
  readonly blocks: readonly PaintedWorkTreeBlock[];
  /** The names of the columns, for the row above; only a turn with agents or workflows has them. */
  readonly columnNames?: Line | undefined;
  readonly live?: readonly LiveTreeRow[] | undefined;
}

/** How long the running mark stays in each position. */
const RUNNING_FRAME_MS = 200;

const runningGlyph = ({ running }: LaneGlyphSet, now: number): string => running[Math.floor(now / RUNNING_FRAME_MS) % running.length]!;

function glyphForGutterCell(gc: GutterCell, glyphs: LaneGlyphSet, beadStatus: BeadStatus | undefined, now: number): string {
  switch (gc.role) {
    case 'vert': return glyphs.vert;
    case 'horiz': return glyphs.horiz;
    case 'branch': return glyphs.branch;
    case 'cross': return glyphs.cross;
    case 'join': return glyphs.join;
    case 'spawn': return glyphs.spawnCorner;
    case 'merge': return glyphs.mergeCorner;
    case 'open': return glyphs.openCorner;
    case 'close': return glyphs.closeCorner;
    case 'folded': return beadStatus === 'running' ? runningGlyph(glyphs, now) : beadStatus === 'error' ? glyphs.fail : glyphs.foldedLane;
    case 'turn': return glyphs.foldClosed;
    case 'bead':
      if (beadStatus === 'error') return glyphs.fail;
      if (beadStatus === 'warn') return glyphs.warn;
      if (beadStatus === 'cancelled' || beadStatus === 'waiting') return glyphs.cancel;
      if (beadStatus === 'bg') return glyphs.bg;
      if (beadStatus === 'running') return runningGlyph(glyphs, now);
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
    case 'cancelled':
    case 'waiting': return tokens.textFaint;
    case 'bg': return tokens.info;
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
      fg: ((gc.role === 'bead' || gc.role === 'folded') && beadStatus ? beadColor(beadStatus, tokens) : undefined)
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

/** Opened calls beside the lanes they were last drawn next to, so a turn that grows reuses their rows. */
const placedBodies = new WeakMap<PaintedBody, { readonly key: string; readonly lines: readonly TreeRow[] }>();
/** The same for the groups of long text. */
const placedText = new WeakMap<RowGroup, { readonly key: string; readonly group: RowGroup }>();
/** And for the rows of what was written, as `renderProse` gave them. */
const placedProse = new WeakMap<readonly TreeRow[], { readonly key: string; readonly lines: readonly TreeRow[] }>();

interface KeptRow {
  readonly look: string;
  readonly line: Line;
}

/** The row an event was last drawn as, and the blank one above it. */
const keptRows = new WeakMap<LaneEvent, { readonly own?: KeptRow | undefined; readonly gap?: KeptRow | undefined }>();

function keepRow(ev: LaneEvent, which: 'own' | 'gap', look: string, draw: () => Line): Line {
  const kept = keptRows.get(ev);
  const known = kept?.[which];
  if (known?.look === look) return known.line;
  const line = draw();
  keptRows.set(ev, { ...kept, [which]: { look, line } });
  return line;
}

/** Give up the rows that an event was drawn as. */
export const forgetKeptRows = (ev: LaneEvent): boolean => keptRows.delete(ev);

const gutterKey = (cells: Line): string => cells.map((c) => `${c.char}${c.fg}${c.bold}`).join();

/** With less room than this for text, agents and workflows take one row each until they are opened. */
const NARROW_TEXT = 40;
/** Each lane's names stand this much right of those on the lane it left. */
const LEVEL_INDENT = 2;
/** What the assistant wrote lines up with the names, right of their fold marks. */
const PROSE_INDENT = 2;

const indentCells = (n: number): Cell[] => Array.from({ length: n }, () => ({ ...createEmptyCell(), chrome: true }));

/** What is left to draw once folded turns and lanes are put away. A folded turn keeps its answer. */
function foldLanes(
  events: readonly LaneEvent[],
  isHeadFolded: (ev: Extract<LaneEvent, { kind: 'head' }>) => boolean,
  isLaneFolded: (ev: Extract<LaneEvent, { kind: 'spawn' }>) => boolean,
  isWorkOpen: (ev: Extract<LaneEvent, { kind: 'spawn' }>) => boolean,
): LaneEvent[] {
  const kept: LaneEvent[] = [];
  let isTurnFolded = false;
  const away = new Set<string>();
  /** How many of the next events are work that is put away. */
  let skipped = 0;
  for (const ev of events) {
    if (skipped > 0) {
      skipped -= 1;
    } else if (ev.kind === 'head') {
      isTurnFolded = isHeadFolded(ev);
      kept.push(isTurnFolded === Boolean(ev.folded) ? ev : { ...ev, folded: isTurnFolded });
    } else if (isTurnFolded) {
      if (ev.kind === 'answer') kept.push(ev);
    } else if (ev.kind === 'spawn') {
      if (away.has(ev.parent)) {
        away.add(ev.lane);
      } else if (isLaneFolded(ev)) {
        away.add(ev.lane);
        kept.push({ ...ev, kind: 'folded', lane: ev.parent, child: ev.lane });
      } else if (ev.ownEvents === undefined || isWorkOpen(ev)) {
        kept.push(ev);
      } else {
        skipped = ev.ownEvents;
        kept.push({ ...ev, isWorkAway: true });
      }
    } else if (ev.kind === 'merge') {
      const lanes = ev.lanes.filter((lane) => !away.has(lane));
      if (lanes.length === ev.lanes.length) kept.push(ev);
      else if (lanes.length > 0) kept.push({ ...ev, lanes });
    } else if (ev.kind === 'answer' || !away.has(ev.lane)) {
      kept.push(ev);
    }
  }
  return kept;
}

type BeadEvent = Extract<LaneEvent, { kind: 'bead' }>;

/** The row of steps that were put away. */
function putAwayRow(id: string, steps: readonly BeadEvent[]): BeadEvent {
  const calls = steps.filter((step) => !step.unmarked);
  const running = calls.findLast((step) => step.status === 'running');
  const failed = calls.filter((step) => step.status === 'error' || step.status === 'warn').length;
  const shown = calls.length > 0 ? calls : steps;
  const count = shown.reduce((n, step) => n + (step.members?.length ?? 1), 0);
  return {
    kind: 'bead',
    id,
    lane: steps[0]!.lane,
    tool: countOf(count, 'step'),
    arg: running ? [running.doing ?? running.tool, running.arg].filter(Boolean).join(' ') : [...new Set(shown.map((step) => step.tool))].join(', '),
    status: running ? 'running' : failed > 0 ? 'warn' : 'ok',
    ...(running?.startedAt !== undefined ? { startedAt: running.startedAt } : { elapsedMs: timeSpent(steps) }),
    ...(failed > 0 ? { result: [{ text: `${failed} failed`, tone: 'warn' }] } : running ? {} : { result: [] }),
    members: steps.flatMap((step) => [step.id, ...step.members ?? []]),
    isPutAway: true,
  };
}

/**
 * Steps that follow one another in the main lane can be put away together. Gives what is left to draw, and for each step
 * that shows, the name of those that it is among.
 */
function putAway(
  events: readonly LaneEvent[],
  isAway: (section: string) => boolean,
): { readonly events: readonly LaneEvent[]; readonly sections: ReadonlyMap<string, string> } {
  const kept: LaneEvent[] = [];
  const sections = new Map<string, string>();
  let steps: BeadEvent[] = [];
  const end = (): void => {
    // The calls under an opened shared row are not steps of their own.
    const listed = new Set(steps.flatMap((step) => step.members ?? []));
    const own = steps.filter((step) => !listed.has(step.id));
    const id = `steps:${own[0]?.members?.[0] ?? own[0]?.id}`;
    if (own.length > 1 && isAway(id)) {
      kept.push(putAwayRow(id, own));
    } else {
      if (own.length > 1) for (const step of steps) sections.set(step.id, id);
      kept.push(...steps);
    }
    steps = [];
  };
  for (const ev of events) {
    if (ev.kind === 'bead' && ev.lane === 'spine' && !ev.file && !ev.server && !ev.agentId) {
      steps.push(ev);
    } else {
      end();
      kept.push(ev);
    }
  }
  end();
  return { events: kept, sections };
}

/**
 * Paint a multi-lane Work Tree into typed 2D `Line[]` (`Cell[]`) with chrome-tagged gutters,
 * tool calls that open to show what they gave back, and the `blocks` that can be selected.
 */
export function paintWorkTree(options: PaintWorkTreeOptions): PaintedWorkTree {
  const expandedIds = options.expandedIds ?? new Set<string>();
  const foldedIds = options.foldedIds ?? new Set<string>();
  const glyphs = LANE_GLYPHS[options.glyphMode ?? detectLaneGlyphMode()];
  const width = clampTerminalDimension(options.width, 80, MAX_TERMINAL_DIMENSION, 1);
  const tokens = options.tokens ?? (options.isLight ? DEFAULT_LIGHT_TOKENS : DEFAULT_DARK_TOKENS);

  interface Arranged {
    readonly visibleEvents: readonly LaneEvent[];
    readonly sections: ReadonlyMap<string, string>;
    readonly layout: LaneGraphLayout;
  }
  const arrange = (narrow: boolean): Arranged => {
    const isOpened = (ev: LaneEvent): boolean => Boolean(options.unfoldedIds?.has(ev.id));
    const { events: visibleEvents, sections } = putAway(groupBeads(foldLanes(
      options.events,
      (ev) => foldedIds.has(ev.id) || (Boolean(ev.folded) && !isOpened(ev)),
      // The steps on the lane of another are put away with the workflow, not with that one.
      (ev) => (foldedIds.has(ev.id) && ev.ownEvents === undefined) || ((narrow || Boolean(ev.foldsItself)) && !isOpened(ev)),
      isOpened,
    ), expandedIds), (section) => foldedIds.has(section));
    const palette = [tokens.primary, tokens.secondary, tokens.info, tokens.accent, ...(options.isLight ? LIGHT_LANES : LANE_PALETTE.slice(4))];
    return { visibleEvents, sections, layout: layoutLaneGraph(visibleEvents, palette) };
  };
  let arranged = arrange(false);
  if (width - GUTTER_X - arranged.layout.gutterWidth < NARROW_TEXT && arranged.layout.maxSlots > 1) arranged = arrange(true);
  const { visibleEvents, sections, layout } = arranged;
  /** Whether the calls of a shared row are listed under it. */
  const isListed = (ev: BeadEvent): boolean => !ev.isPutAway && isGroupOpen(ev, expandedIds);
  const listedUnder = new Map(visibleEvents.flatMap((ev) =>
    (ev.kind === 'bead' && ev.members && isListed(ev) ? ev.members.map((id) => [id, ev.id] as const) : [])));
  const textCol = GUTTER_X + layout.gutterWidth;
  const lines: TreeRow[] = [];
  const blocks: PaintedWorkTreeBlock[] = [];
  const live: LiveTreeRow[] = [];

  // Where each agent started and how deep it is, and which rows are the selected one's.
  const spawns = new Map<string, { readonly id: string; readonly parent: string }>();
  const levels = new Map<string, number>();
  let headId: string | undefined;
  for (const ev of visibleEvents) {
    if (ev.kind === 'spawn') {
      spawns.set(ev.lane, { id: ev.id, parent: ev.parent });
      levels.set(ev.lane, (levels.get(ev.parent) ?? 0) + 1);
    }
    if (ev.kind === 'head') headId = ev.id;
  }
  /** The lane an event's text belongs to; an agent's name still stands with the lane that started it. */
  const textLane = (ev: LaneEvent): string =>
    (ev.kind === 'spawn' ? ev.parent : ev.kind === 'bead' || ev.kind === 'row' || ev.kind === 'folded' ? ev.lane : 'spine');
  const levelOf = (lane: string): number => levels.get(lane) ?? 0;
  const deepest = Math.max(0, ...visibleEvents.map((ev) => levelOf(textLane(ev)))) * LEVEL_INDENT;
  const isFull = options.events.some((ev) => ev.kind === 'spawn');
  const columns = placeColumns(width, textCol + deepest, isFull);
  const isSelected = (ev: LaneEvent): boolean => options.focusedId !== undefined && (
    ev.id === options.focusedId
    || (ev.kind === 'bead' && !isListed(ev) && Boolean(ev.members?.includes(options.focusedId)))
  );
  const litLanes = new Set<string>();
  const selected = visibleEvents.find(isSelected);
  let litLane = selected?.kind === 'bead' || selected?.kind === 'spawn' ? selected.lane : undefined;
  while (litLane !== undefined && spawns.has(litLane) && !litLanes.has(litLane)) {
    litLanes.add(litLane);
    litLane = spawns.get(litLane)!.parent;
  }
  const look: GutterLook = { glyphs, tokens, litLanes };
  const rowLook = `${options.themeKey ?? Object.values(tokens).join(' ')}:${glyphs.foldClosed}:${width}:${Object.values(columns).join()}`;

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

  const paintBody = (body: ToolBody, from: number, whole: boolean): PaintedBody => paintToolBody(body, Math.max(1, width - from), whole, {
    tokens,
    isLight: options.isLight ?? false,
    themeKey: options.themeKey,
    terminalBg: options.terminalBg,
    highlighter: options.highlighter,
  });
  /** An opened call's rows beside the lanes. */
  const pushBody = (painted: PaintedBody, gutter: Line, level: number): void => {
    const key = `${width}:${level}:${gutterKey(gutter)}`;
    let placed = placedBodies.get(painted);
    if (placed?.key !== key) {
      const indent = indentCells(level * LEVEL_INDENT);
      const place = (row: Line): Line => finalizeRow([{ ...gutter[0]! }, ...gutter.slice(1), ...indent, ...row]);
      placed = { key, lines: painted.rows.map((row) => (isRowGroup(row) ? row.placed(place, width) : place(row))) };
      placedBodies.set(painted, placed);
    }
    for (const row of placed.lines) lines.push(row);
  };

  /** The row before, and whether it was opened. */
  let before: { readonly ev: LaneEvent; readonly at: number; readonly opened: boolean } | undefined;
  /** Whether a blank row belongs between the row before and `ev`. */
  const isApart = (ev: LaneEvent): boolean => {
    // The row a lane ends on is as good as blank.
    if (!before || before.ev.kind === 'head' || before.ev.kind === 'merge' || ev.kind === 'merge') return false;
    if (ev.kind === 'answer' || before.ev.kind === 'row' || before.opened) return true;
    const lane = textLane(ev);
    const lastLane = before.ev.kind === 'spawn' ? before.ev.lane : textLane(before.ev);
    if (lastLane !== lane && levelOf(lastLane) > levelOf(lane)) return true;
    return lane === 'spine' && (ev.kind === 'spawn' || ev.kind === 'row');
  };

  for (let i = 0; i < visibleEvents.length; i += 1) {
    const ev = visibleEvents[i]!;
    const gRow = layout.rows[i]!;
    const cRow = layout.cont[i]!;
    const level = levelOf(textLane(ev));
    const from = textCol + level * LEVEL_INDENT;
    const pushGap = (): void => {
      if (!before || !isApart(ev)) return;
      const gutter = buildGutterCells(layout.cont[before.at]!, look, false);
      lines.push(keepRow(ev, 'gap', `${width}:${gutterKey(gutter)}`, () => finalizeRow(gutter)));
    };

    if (ev.kind === 'row' && ev.body) {
      pushGap();
      pushBody(paintBody(ev.body, from, true), buildGutterCells(cRow, look, false), level);
      before = { ev, at: i, opened: false };
      continue;
    }
    if ((ev.kind === 'row' || ev.kind === 'answer') && options.renderProse && ev.markdown !== undefined) {
      const rows = options.renderProse(ev, width - from);
      if (rows.every((row) => !isRowGroup(row) && row.every((cell) => cell.char.trim() === ''))) continue;
      pushGap();
      const indent = indentCells(level * LEVEL_INDENT + PROSE_INDENT);
      const ownerId = (ev.kind === 'row' ? spawns.get(ev.lane)?.id : undefined) ?? headId;
      /** A row beside the lanes; the first of all has the mark of the text. */
      const place = (row: Line, isFirst: boolean, focused: boolean): Line => {
        const cells = [...buildGutterCells(isFirst ? gRow : cRow, look, focused), ...indent, ...row.slice(GUTTER_X)];
        // Copying joins wrapped rows by what the first cell says.
        const { wrapJoin, verbatim, copyAs } = row[0]!;
        cells[0] = {
          ...cells[0]!,
          ...(wrapJoin !== undefined ? { wrapJoin } : {}),
          ...(verbatim !== undefined ? { verbatim } : {}),
          ...(copyAs !== undefined ? { copyAs } : {}),
        };
        return finalizeRow(cells);
      };
      const laneKey = `${width}:${level}:${ownerId ?? ''}:${gutterKey(buildGutterCells(cRow, look, false))}`;
      const firstKey = `${laneKey}:${gutterKey(buildGutterCells(gRow, look, false))}`;
      const placeGroup = (group: RowGroup, r: number): RowGroup => {
        const key = r === 0 ? firstKey : laneKey;
        let placed = placedText.get(group);
        if (placed?.key !== key) {
          placed = { key, group: group.placed((line, at, focused) => place(line, r === 0 && at === 0, focused), width, ownerId) };
          placedText.set(group, placed);
        }
        return placed.group;
      };
      let placed = placedProse.get(rows);
      if (placed?.key !== firstKey) {
        placed = { key: firstKey, lines: rows.map((row, r) => (isRowGroup(row) ? placeGroup(row, r) : place(row, r === 0, false))) };
        placedProse.set(rows, placed);
      }
      let nth = 0;
      rows.forEach((row, r) => {
        const block = isRowGroup(row) ? undefined : textRowBlock(row, `${ev.id}:${nth + 1}`, lines.length, ownerId);
        if (block) {
          nth += 1;
          blocks.push(block);
        }
        const focused = block !== undefined && options.focusedId === block.id;
        lines.push(focused && !isRowGroup(row) ? place(selectTextRow(row, glyphs.focusBar, tokens), r === 0, true) : placed.lines[r]!);
      });
      before = { ev, at: i, opened: false };
      continue;
    }
    pushGap();
    const isFocused = isSelected(ev);
    const isExpanded = ev.kind === 'bead' && (isListed(ev) || (Boolean(ev.opensItself) && !foldedIds.has(ev.id)));
    const isWorkAway = ev.kind === 'spawn' && Boolean(ev.isWorkAway);
    const isFolded = ev.kind === 'folded' || isWorkAway || (ev.kind === 'head' && Boolean(ev.folded));
    const startRow = lines.length;

    const beadStatus = ev.kind === 'bead' ? ev.status
      : ev.kind !== 'folded' ? undefined
        : ev.problem ? 'error' : ev.startedAt !== undefined && ev.elapsedMs === undefined ? 'running' : undefined;
    const laneColor = layout.laneColors.get(ev.kind === 'spawn' ? ev.lane : ev.kind === 'folded' ? ev.child : textLane(ev)) ?? tokens.text;
    const body = ev.kind === 'bead' && isExpanded ? (options.bodyOf ? options.bodyOf(ev) : ev.body) : undefined;
    const isWhole = options.uncappedIds?.has(ev.id) ?? false;
    const painted = body ? paintBody(body, from, isWhole) : undefined;

    let blockKind: 'turn' | 'lane' | 'bead' | undefined;
    let rawContent = '';
    let agentId: string | undefined;
    let processId: string | undefined;
    let left: readonly TextPart[] = [];
    let facts: RowFacts = {};
    let isRunning = false;
    let enter: string | undefined;
    let arrow: TreeRowText['arrow'];

    if (ev.kind === 'head') {
      blockKind = 'turn';
      facts = ev;
      isRunning = ev.startedAt !== undefined && ev.elapsedMs === undefined;
      rawContent = sanitizeDisplayText(ev.label);
      left = [{ text: `${glyphs.foldedTurn} `, fg: tokens.brand, bold: true, chrome: true }, { text: rawContent, fg: tokens.text }];
      enter = isFolded ? 'unfold' : 'fold';
    } else if (ev.kind === 'spawn' || ev.kind === 'folded') {
      blockKind = 'lane';
      facts = ev;
      isRunning = ev.startedAt !== undefined && ev.elapsedMs === undefined;
      agentId = ev.agentId;
      const label = sanitizeDisplayText(ev.label);
      const note = sanitizeDisplayText((isFolded ? ev.closedNote : undefined) ?? ev.note ?? '');
      left = [
        { text: `${isFolded ? glyphs.foldClosed : glyphs.foldOpen} `, fg: tokens.textFaint, chrome: true },
        { text: label, fg: laneColor, bold: true },
        ...(note ? [{ text: `   ${note}`, fg: tokens.textFaint }] : []),
      ];
      enter = agentId ? 'open chat' : isFolded ? 'unfold' : 'fold';
      if (agentId) arrow = isFolded ? ['→', 'show work'] : ['←', 'hide work'];
      rawContent = note ? `${label}: ${note}` : label;
    } else if (ev.kind === 'bead') {
      blockKind = 'bead';
      processId = ev.processId;
      agentId = ev.agentId;
      isRunning = ev.status === 'running';
      const isThinking = ev.body?.kind === 'thinking';
      facts = !isThinking || isRunning ? ev
        : { ...ev, result: [{ text: countOf((painted ?? paintBody(ev.body!, from, isWhole)).lineCount ?? 0, 'line'), tone: 'plain' }] };
      const opens = !(isThinking && isRunning && !isExpanded) && (ev.body !== undefined || ev.output !== undefined || ev.members !== undefined);
      const name = sanitizeDisplayText(isRunning ? ev.doing ?? ev.tool : ev.tool);
      const arg = ev.arg ? sanitizeDisplayText(ev.arg) : '';
      const nameColor = isThinking ? tokens.reasoning
        : ev.status === 'waiting' ? tokens.textFaint
          : isRunning || isFocused || !arg ? tokens.text : tokens.textMuted;
      left = [
        { text: opens ? `${isExpanded ? glyphs.foldOpen : glyphs.foldClosed} ` : '  ', fg: tokens.textFaint, chrome: true },
        { text: arg ? `${name} ` : name, fg: nameColor, bold: isRunning },
        { text: arg, fg: tokens.text, bold: isFocused },
      ];
      enter = agentId ? 'open chat' : processId || ev.server || ev.file ? 'open' : opens ? (isExpanded ? 'close' : 'open') : undefined;
      rawContent = arg ? `${name} ${arg}` : name;
    } else if (ev.kind !== 'merge' && ev.label) {
      left = [{ text: ev.label, fg: tokens.text }];
    }

    const { startedAt, elapsedMs, tools } = facts;
    const cost = facts.costUsd ? costText(facts, formatCost) : undefined;
    const factColor = isRunning ? laneColor : tokens.textMuted;
    const result = resultParts(facts.result ?? (isRunning ? [{ text: 'running', tone: 'live' }] : []), tokens, laneColor);
    const row: TreeRowText = {
      left,
      result,
      enter,
      arrow,
      isFile: ev.kind === 'bead' && ev.file !== undefined,
      ...(tools ? { tools: { text: String(tools), fg: tokens.textMuted } } : {}),
      ...(cost ? { cost: { text: cost, fg: tokens.textMuted } } : {}),
    };
    const draw = (now: number): Line => {
      const prefix = [...buildGutterCells(gRow, look, isFocused, beadStatus, now), ...indentCells(level * LEVEL_INDENT)];
      if (isFocused) prefix[prefix.length - 1] = { ...prefix.at(-1)!, bg: selectionFill(tokens, 0) };
      const ms = elapsedMs ?? (isRunning && startedAt !== undefined ? now - startedAt : undefined);
      // On the row that a lane begins with, the lane has the place of the mark that turns.
      const own = isRunning && ev.kind === 'spawn'
        ? { ...row, left: [left[0]!, { text: `${runningGlyph(glyphs, now)} `, fg: laneColor, bold: true, chrome: true }, ...left.slice(1)] } : row;
      const text = drawRowText(ms === undefined ? own : { ...own, time: timePart(ms, factColor) }, from, width, columns, tokens, isFocused);
      return finalizeRow([...prefix, ...text]);
    };
    if (isRunning) {
      live.push({ row: lines.length, draw });
      lines.push(draw(options.now ?? 0));
    } else {
      const gutter = gutterKey(buildGutterCells(gRow, look, isFocused, beadStatus));
      lines.push(keepRow(ev, 'own', `${rowLook}:${from}:${isExpanded}:${laneColor}:${gutter}`, () => draw(0)));
    }

    let moreRow: number | undefined;
    if (painted) {
      if (painted.moreRow !== undefined) moreRow = lines.length + painted.moreRow;
      pushBody(painted, buildGutterCells(cRow, look, isFocused), level);
    }
    before = { ev, at: i, opened: painted !== undefined && painted.rows.length > 0 };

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
        ...(ev.kind === 'bead' && ev.server ? { server: ev.server } : {}),
        ...(ev.kind === 'bead' && ev.file ? { file: ev.file } : {}),
        ...(ownerId ? { ownerId } : {}),
        ...(ev.kind === 'bead' && ev.members ? { members: ev.members } : {}),
        ...(ev.kind === 'bead' && isExpanded && enter ? { open: true } : {}),
        ...(ev.kind === 'bead' && ev.opensItself ? { opensItself: true } : {}),
        ...(ev.kind === 'bead' && ev.isPutAway ? { isPutAway: true } : {}),
        ...(isWorkAway ? { isWorkAway: true } : {}),
        ...(blockKind === 'lane' ? { foldMark: from } : {}),
        ...(listedUnder.has(ev.id) ? { listedUnder: listedUnder.get(ev.id) } : {}),
        ...(sections.has(ev.id) ? { section: sections.get(ev.id) } : {}),
        ...(moreRow !== undefined ? { moreRow } : {}),
        ...(beadStatus === 'error' || beadStatus === 'warn' || ((ev.kind === 'spawn' || ev.kind === 'folded') && ev.problem) ? { problem: true } : {}),
      });
    }
  }

  return { lines, blocks, live, ...(isFull ? { columnNames: drawColumnNames(columns, width, tokens) } : {}) };
}

export interface WorkTreeKeyAction {
  readonly handled: boolean;
  readonly passThrough?: boolean | undefined;
  readonly copyBlock?: PaintedWorkTreeBlock | undefined;
  readonly saveBlock?: PaintedWorkTreeBlock | undefined;
  readonly bookmarkBlock?: PaintedWorkTreeBlock | undefined;
  readonly openAgentId?: string | undefined;
  readonly openProcessId?: string | undefined;
  readonly openServer?: ProgramServerRef | undefined;
  readonly openFile?: MessageFile | undefined;
  readonly openAbout?: AssistantAbout | undefined;
  readonly openTable?: FullTable | undefined;
  readonly takeWay?: OfferedWay | undefined;
  /** Code in a reply was folded or unfolded, so replies outside a turn's tree have to be drawn again. */
  readonly redrawReplies?: boolean | undefined;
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
    const last = (anchorRow === undefined ? undefined : blocks.findLast((b) => b.startRow <= anchorRow)) ?? blocks.at(-1)!;
    // Of what can be done about a failed reply, the first thing is the likeliest.
    this.focusedId = ((last.offers && blocks.find((b) => b.offers?.replyId === last.offers?.replyId)) ?? last).id;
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
    if (block.opensItself) this.folded.add(block.id);
    this.focusedId = block.id;
    this.revision += 1;
  }

  /**
   * Nothing is left to close on this row, so close the part of the tree that it is in: the shared row it is listed under,
   * the steps around it, or the agent or workflow it belongs to. The reply as a whole is only folded on its own first row,
   * which can be far above.
   */
  private closeAround(block: PaintedWorkTreeBlock, blocks: readonly PaintedWorkTreeBlock[]): WorkTreeKeyAction {
    const shared = block.listedUnder === undefined ? undefined : blocks.find((b) => b.id === block.listedUnder);
    const owner = blocks.find((b) => b.id === block.ownerId && b.kind === 'lane');
    if (shared) {
      this.close(shared);
      return { handled: true, scrollToRow: shared.startRow };
    }
    if (block.section !== undefined) {
      this.folded.add(block.section);
      this.focusedId = block.section;
      this.revision += 1;
      const first = blocks.find((b) => b.section === block.section);
      return { handled: true, ...(first ? { scrollToRow: first.startRow } : {}) };
    }
    if (!owner) return { handled: true };
    this.setFolded(owner.id, true);
    this.focusedId = owner.id;
    return { handled: true, scrollToRow: owner.startRow };
  }

  /** Open a call, or show the rest of one that is open. */
  private open(block: PaintedWorkTreeBlock): void {
    if (block.isPutAway) {
      this.folded.delete(block.id);
      // Its own row is gone then.
      if (this.focusedId === block.id) this.focusedId = block.members?.[0];
    } else if (block.open) {
      this.uncapped.add(block.id);
    } else {
      this.folded.delete(block.id);
      this.expanded.add(block.id);
    }
    this.revision += 1;
  }

  /** Show what is inside a closed row, or the rest of a call that is open, without selecting it. */
  openRow(block: PaintedWorkTreeBlock): void {
    if (block.code) this.setExpanded(block.code.id, true);
    else if (block.kind === 'bead') this.open(block);
    else this.setFolded(block.id, false);
  }

  /** Open or close an agent or a workflow in the chat. */
  toggleLane(block: PaintedWorkTreeBlock): WorkTreeKeyAction {
    this.select(block.id);
    this.setFolded(block.id, !block.folded);
    return { handled: true };
  }

  /** Show all of an opened call or of long code, or put long code away again. */
  toggleRest(block: PaintedWorkTreeBlock): WorkTreeKeyAction {
    this.select(block.id);
    if (block.code) {
      this.setExpanded(block.code.id, !block.code.open);
      return { handled: true, redrawReplies: true };
    }
    this.open(block);
    return { handled: true };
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

    const current = this.findFocused(blocks);
    if (key.name === 'return' && !current) {
      // It was meant for the row, not for what is in the message box.
      this.leaveFocus();
      return { handled: true, statusNotice: 'This is no longer in the chat' };
    }
    if (blocks.length === 0) {
      this.leaveFocus();
      return key.name === 'escape' ? { handled: true } : { handled: false, passThrough: true };
    }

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
    if (current?.code && (key.name === 'return' || (key.name === 'right' && !current.code.open) || (key.name === 'left' && current.code.open))) {
      return this.toggleRest(current);
    }
    if (key.name === 'left' && current) {
      if ((current.kind === 'turn' || current.kind === 'lane') && !current.folded) {
        this.setFolded(current.id, true);
      } else if (this.uncapped.has(current.id)) {
        this.uncapped.delete(current.id);
        this.revision += 1;
      } else if (current.open) {
        this.close(current);
      } else {
        return this.closeAround(current, blocks);
      }
      return { handled: true };
    }
    if (key.name === 'n' && !key.ctrl && !key.alt) {
      const next = [...blocks.slice(idx + 1), ...blocks.slice(0, idx + 1)].find((b) => b.problem);
      if (!next) return { handled: true, statusNotice: 'Nothing failed here' };
      this.select(next.id);
      return { handled: true, scrollToRow: next.startRow };
    }
    if (current?.offers && (key.name === 'return' || key.name === 'right')) {
      return key.name === 'return' ? { handled: true, takeWay: current.offers } : { handled: true };
    }
    if (current?.about && (key.name === 'return' || key.name === 'right')) {
      return key.name === 'return' ? { handled: true, openAbout: current.about } : { handled: true };
    }
    if (current?.table && (key.name === 'return' || key.name === 'right')) {
      return key.name === 'return' ? { handled: true, openTable: current.table } : { handled: true };
    }
    if (key.name === 'right' && current) {
      if (current.kind === 'turn' || current.kind === 'lane') {
        this.setFolded(current.id, false);
      } else if (!current.code) {
        this.open(current);
      }
      return { handled: true };
    }
    if (key.name === 'return' && current) {
      if (current.agentId) return { handled: true, openAgentId: current.agentId };
      if (current.processId) return { handled: true, openProcessId: current.processId };
      if (current.server) return { handled: true, openServer: current.server };
      if (current.file) return { handled: true, openFile: current.file };
      if (current.kind === 'turn' || current.kind === 'lane') {
        const currentlyFolded = current.folded ?? this.folded.has(current.id);
        this.setFolded(current.id, !currentlyFolded);
      } else if (current.open || this.expanded.has(current.id)) {
        this.close(current);
      } else {
        this.open(current);
      }
      return { handled: true };
    }
    if (key.name === 'y' && !key.ctrl && !key.alt) {
      if (current) return { handled: true, copyBlock: current };
      return {
        handled: true,
        statusNotice: 'This step is no longer in the chat. Go to another one with ↑/↓, or back with Esc',
      };
    }
    if (key.name === 's' && !key.ctrl && !key.alt) {
      if (current) return { handled: true, saveBlock: current };
      return {
        handled: true,
        statusNotice: 'This step is no longer in the chat. Go to another one with ↑/↓, or back with Esc',
      };
    }
    if (key.name === 'b' && !key.ctrl && !key.alt) {
      if (current) return { handled: true, bookmarkBlock: current };
      return {
        handled: true,
        statusNotice: 'This step is no longer in the chat. Go to another one with ↑/↓, or back with Esc',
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
  /** Where each session was left. */
  readonly views?: Record<string, SessionView> | undefined;
}

export interface SessionView {
  /** Rows it was scrolled up from the end. */
  readonly scroll?: number | undefined;
  /** What stood at the top of the screen then. How many rows are below it is only known once they were drawn. */
  readonly top?: Place | undefined;
  /** What was being written. */
  readonly draft?: string | undefined;
  /** The messages in the draft that were sent, and nobody here knows whether they arrived. */
  readonly unanswered?: readonly UnansweredMessage[] | undefined;
  /** The service it is of. Not there from before 4.5.0. */
  readonly service?: string | undefined;
}

/** Before there could be several, the one message stood there by itself. */
export function readUnanswered(value: unknown): readonly UnansweredMessage[] {
  return (Array.isArray(value) ? value : [value]).flatMap((one) => {
    const { key, text, before } = (one ?? {}) as Record<string, unknown>;
    if (typeof key !== 'string' || typeof text !== 'string') return [];
    return [{ key, text, ...(Array.isArray(before) ? { before: before.filter((id) => typeof id === 'string') } : {}) }];
  });
}

function readPlace(value: unknown): Place | undefined {
  const { block, group, groupsBefore, chars, text, isBlank } = (value ?? {}) as Record<string, unknown>;
  if (typeof block !== 'string' || typeof groupsBefore !== 'number' || typeof chars !== 'number' || typeof text !== 'string') return undefined;
  return { block, group: typeof group === 'string' ? group : undefined, groupsBefore, chars, text, isBlank: isBlank === true };
}

/** How many sessions stay scrolled where they were. */
const MAX_VIEWS = 50;
const FOLD_STATE = 'fold state';

function foldsIn(value: unknown): FoldStoreSnapshot | undefined {
  const file = value as FoldStoreSnapshot | null;
  return file?.version === 1 && file.folds && typeof file.folds === 'object' ? file : undefined;
}

/** Gives back the same object when it changes nothing. */
type FoldStoreChange = (left: FoldStoreSnapshot) => FoldStoreSnapshot;

/**
 * Keeps how each session was left on screen: what was folded and opened, how far it was scrolled, and what was being written.
 * What is saved counts from then on. It is on the disk once the steps are done that saving it returns.
 */
export class WorkTreeFoldStore {
  /** What is not on the disk yet, the oldest first. All windows write the same file, so each change is made to what is there then. */
  private readonly pending: FoldStoreChange[] = [];
  /** The draft of each session as this window has found or left it. */
  private readonly known = new Map<string, string>();

  constructor(readonly filePath: string) {}

  private readFile(): PrivateJson<FoldStoreSnapshot> {
    return readPrivateJson(this.filePath, foldsIn);
  }

  /** What is said when it can't be read. */
  problem(): string | undefined {
    return whyNotReadable(this.filePath, foldsIn);
  }

  private read({ value = { version: 1, folds: {} } } = this.readFile(), changes: readonly FoldStoreChange[] = this.pending): FoldStoreSnapshot {
    return changes.reduce((left, change) => change(left), value);
  }

  private change(change: FoldStoreChange): () => Steps {
    const now = this.read();
    if (change(now) !== now) this.pending.push(change);
    const last = this.pending.at(-1);
    return last ? () => inTurn(dirname(this.filePath), 'worktree-folds', FOLD_STATE, () => this.write(last)) : NOTHING_TO_DO;
  }

  /** With the changes before it that could not be written. */
  private *write(change: FoldStoreChange): Steps {
    const due = this.pending.slice(0, this.pending.indexOf(change) + 1);
    if (due.length === 0) return;
    const before = this.readFile();
    const { folds, views = {} } = this.read(before, due);
    const bounded = Object.fromEntries(Object.entries(folds).slice(-MAX_FOLD_KEYS).map(([k, v]) => [k, Boolean(v)]));
    const all = Object.entries(views);
    const kept = Object.fromEntries(all.filter(([, view], at) => view.draft || at >= all.length - MAX_VIEWS));
    yield* privateFile(this.filePath, `${JSON.stringify({
      version: 1,
      folds: bounded,
      ...(Object.keys(kept).length > 0 ? { views: kept } : {}),
    }, null, 2)}\n`, FOLD_STATE, before);
    this.pending.splice(0, due.length);
  }

  /** Whether this window has found or left this draft in the session, and nothing was changed in it since. */
  isUntouched(sessionId: string, draft: string): boolean {
    return (this.known.get(sessionId) ?? '') === draft;
  }

  /** The same as `loadView`, for a session whose draft is taken up in this window. */
  takeView(sessionId: string): SessionView {
    const view = this.loadView(sessionId);
    this.known.set(sessionId, view.draft ?? '');
    return view;
  }

  loadView(sessionId: string): SessionView {
    const view: unknown = this.read().views?.[sessionId];
    if (!view || typeof view !== 'object') return {};
    const { scroll, top, draft, unanswered, service } = view as Record<string, unknown>;
    const place = readPlace(top);
    return {
      ...(typeof scroll === 'number' && Number.isFinite(scroll) ? { scroll } : {}),
      ...(place ? { top: place } : {}),
      ...(typeof draft === 'string' ? { draft } : {}),
      unanswered: readUnanswered(unanswered),
      ...(typeof service === 'string' ? { service } : {}),
    };
  }

  /** The sessions something is kept of beside their folds. */
  kept(): readonly KeptOfChat[] {
    return Object.entries(this.read().views ?? {}).map(([sessionId, { service }]) => ({ sessionId, service }));
  }

  /** For deleted sessions. */
  forget(gone: readonly KeptOfChat[]): () => Steps {
    return this.change((left) => {
      const { folds, views = {} } = left;
      const leftViews = Object.fromEntries(Object.entries(views).filter(([id, { service }]) =>
        !gone.some((one) => one.sessionId === id && one.service === service)));
      const ids = new Set(gone.map(({ sessionId }) => sessionId).filter((id) => !(id in leftViews)));
      const leftFolds = Object.fromEntries(Object.entries(folds).filter(([key]) => !ids.has(key.split('::', 1)[0]!)));
      const hasMore = (before: object, after: object): boolean => Object.keys(before).length > Object.keys(after).length;
      return hasMore(views, leftViews) || hasMore(folds, leftFolds) ? { ...left, folds: leftFolds, views: leftViews } : left;
    });
  }

  /**
   * Keep where a session was left; the end of it with nothing written is where a session opens anyway. A draft that another
   * window has left there meanwhile stays in its place, and one that was only shown here counts for nothing.
   */
  saveView(sessionId: string, { scroll = 0, top, draft = '', unanswered = [], service }: SessionView): () => Steps {
    const known = this.known.get(sessionId) ?? '';
    this.known.set(sessionId, draft);
    const wasOnlyShown = draft === known;
    const own: SessionView = {
      ...(draft && !wasOnlyShown ? { draft, ...(unanswered.length > 0 ? { unanswered } : {}) } : {}),
      ...(service ? { service } : {}),
    };
    const save = this.change((left) => {
      const { views = {} } = left;
      const { [sessionId]: there, ...others } = views;
      const stays = there?.draft && (wasOnlyShown || (there.draft !== known && there.draft !== draft));
      const { scroll: _before, top: _topBefore, ...written } = stays ? there : own;
      if (scroll > 0 || written.draft) {
        return { ...left, views: { ...others, [sessionId]: { ...(scroll > 0 ? { scroll, ...(top ? { top } : {}) } : {}), ...written } } };
      }
      return there ? { ...left, views: others } : left;
    });
    /** With another one in its place this draft was not left there. */
    const look = (): void => {
      if (this.known.get(sessionId) === draft && (this.loadView(sessionId).draft ?? '') !== draft) this.known.set(sessionId, known);
    };
    look();
    return function* () {
      yield* save();
      look();
    };
  }

  /** Load only folds scoped to `sessionId`, preserving other sessions' persisted fold states. */
  loadForSession(sessionId: string): Record<string, boolean> {
    const prefix = `${sessionId}::`;
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(this.read().folds)) {
      if (k.startsWith(prefix)) out[k.slice(prefix.length)] = Boolean(v);
    }
    return out;
  }

  /** Merge `sessionId`-scoped fold states into the sidecar store without overwriting other sessions. */
  saveForSession(sessionId: string, sessionFolds: Readonly<Record<string, boolean>>): () => Steps {
    const prefix = `${sessionId}::`;
    const own = Object.entries(sessionFolds).map(([key, isOpen]) => [`${prefix}${key}`, isOpen] as const);
    return this.change((left) => {
      const others = Object.entries(left.folds).filter(([key]) => !key.startsWith(prefix));
      const isSame = Object.keys(left.folds).length === others.length + own.length && own.every(([key, isOpen]) => left.folds[key] === isOpen);
      return isSame ? left : { ...left, folds: Object.fromEntries([...others, ...own]) };
    });
  }
}
