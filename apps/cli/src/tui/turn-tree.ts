import type { ToolActivitySummary } from '@goodvibes/contracts';
import type { Line } from './cell-grid.ts';
import { stripAllAnsi, stripDangerousAnsi } from './ansi-sanitize.ts';
import { renderThinkingLine } from './compositor.ts';
import type { MarkdownRow } from './markdown-table.ts';
import { renderMarkdownRows } from './renderer.ts';
import { computeSemanticDiff, formatSemanticDiffChip } from './semantic-diff.ts';
import type { SyntaxHighlighter } from './syntax-highlighter.ts';
import { isLightTuiTheme, type TuiThemePalette } from './themes.ts';
import {
  paintWorkTree,
  type BeadStatus,
  type LaneEvent,
  type PaintedWorkTree,
  type ProseEvent,
  type WorkTreeFocusController,
} from './work-tree.ts';
import { computeWrappedTranscriptRows, markdownToTranscriptRow } from './wrap-cache.ts';

/**
 * One turn's work, drawn in the transcript where it happened: header, the prose and tool calls in
 * order on one connected spine, agent lanes branching off it, and the answer closing it.
 */
export interface TurnTree {
  readonly id: string;
  readonly model: string | undefined;
  readonly startedAt: number;
  readonly events: LaneEvent[];
  /** The prose row still being streamed, if any. */
  openProseId: string | undefined;
  proseSeq: number;
  finished: boolean;
  /** Bumped on every change so an unchanged tree is never repainted. */
  version: number;
  painted: PaintedWorkTree;
  paintKey: string;
}

export type TurnOutcome = 'completed' | 'failed' | 'cancelled';

const SPINE = 'spine';
/** Events one turn keeps; past it the oldest rows after the header go first. */
const MAX_TURN_EVENTS = 500;
const MAX_BODY_LINES = 80;
const MAX_PROSE_CHARS = 2 * 1024 * 1024;

export function createTurnTree(id: string, startedAt: number, model?: string): TurnTree {
  const tree: TurnTree = {
    id,
    model,
    startedAt,
    events: [{ kind: 'head', id: `turn:${id}`, label: '' }],
    openProseId: undefined,
    proseSeq: 0,
    finished: false,
    version: 0,
    painted: { lines: [], blocks: [] },
    paintKey: '',
  };
  writeHead(tree, 'working');
  return tree;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  return seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
}

function writeHead(tree: TurnTree, state: 'working' | TurnOutcome, endedAt?: number): void {
  let tools = 0;
  let failed = 0;
  let agents = 0;
  for (const ev of tree.events) {
    if (ev.kind === 'spawn') agents += 1;
    if (ev.kind !== 'bead' || ev.lane !== SPINE) continue;
    tools += 1;
    if (ev.status === 'error') failed += 1;
  }
  const label = [
    tree.model,
    state === 'completed' ? undefined : state,
    tools > 0 ? plural(tools, 'tool') : undefined,
    failed > 0 ? `${failed} failed` : undefined,
    agents > 0 ? plural(agents, 'agent') : undefined,
    endedAt !== undefined ? formatElapsed(endedAt - tree.startedAt) : undefined,
  ].filter(Boolean).join(' · ');
  tree.events[0] = { kind: 'head', id: `turn:${tree.id}`, label };
}

/** Add an event, or replace the one already carrying its id. */
export function putTreeEvent(tree: TurnTree, ev: LaneEvent): void {
  const at = tree.events.findLastIndex((e) => e.id === ev.id);
  if (at >= 0) {
    tree.events[at] = ev;
  } else {
    // Prose after a new call or agent is a new row, so it stays in the order it was written.
    if (ev.kind === 'spawn' || (ev.kind === 'bead' && ev.lane === SPINE)) tree.openProseId = undefined;
    tree.events.push(ev);
    if (tree.events.length > MAX_TURN_EVENTS) tree.events.splice(1, tree.events.length - MAX_TURN_EVENTS);
  }
  if ((ev.kind === 'bead' || ev.kind === 'spawn') && !tree.finished) writeHead(tree, 'working');
  tree.version += 1;
}

/** Continue the prose at the end of the spine, or start a new prose row after a tool call. */
export function appendTreeProse(tree: TurnTree, field: 'markdown' | 'thinking', delta: string): void {
  const open = tree.events.findLast((e) => e.id === tree.openProseId);
  if (open?.kind === 'row' && open[field] !== undefined) {
    const written = open[field];
    if (written.length < MAX_PROSE_CHARS) putTreeEvent(tree, { ...open, [field]: `${written}${delta}` });
    return;
  }
  const id = `prose:${tree.id}:${++tree.proseSeq}`;
  tree.openProseId = id;
  putTreeEvent(tree, { kind: 'row', id, lane: SPINE, label: '', [field]: delta });
}

/** Close the turn: the prose after the last tool call becomes the answer, and nothing is left running. */
export function finishTurnTree(tree: TurnTree, outcome: TurnOutcome, endedAt: number, content?: string): void {
  tree.events.forEach((ev, i) => {
    if (ev.kind === 'bead' && ev.lane === SPINE && ev.status === 'running') tree.events[i] = { ...ev, status: 'cancelled' };
  });
  const last = tree.events.findLast((e) => e.id === tree.openProseId);
  if (last?.kind === 'row' && last.markdown?.trim()) {
    tree.events.splice(tree.events.indexOf(last), 1);
    tree.events.push({ kind: 'answer', id: last.id, label: '', markdown: last.markdown });
  } else if (content?.trim()) {
    tree.events.push({ kind: 'answer', id: `answer:${tree.id}`, label: '', markdown: content });
  }
  tree.openProseId = undefined;
  tree.finished = true;
  writeHead(tree, outcome, endedAt);
  tree.version += 1;
}

const BEAD_STATUS: Readonly<Record<ToolActivitySummary['status'], BeadStatus>> = {
  running: 'running',
  done: 'ok',
  error: 'error',
  cancelled: 'cancelled',
};

/** The symbols and lines a diff-shaped result changed, or undefined when the result is not a diff. */
function readDiff(toolName: string, body: string): { readonly summary: string } | undefined {
  const isDiff = ['edit', 'write', 'multi_edit'].includes(toolName)
    || body.startsWith('@@')
    || body.includes('\n@@')
    || (body.includes('\n+') && body.includes('\n-'));
  if (!isDiff) return undefined;
  const before: string[] = [];
  const after: string[] = [];
  for (const line of body.split('\n')) {
    if (line.startsWith('-') && !line.startsWith('---')) before.push(line.slice(1));
    else if (line.startsWith('+') && !line.startsWith('+++')) after.push(line.slice(1));
  }
  if (before.length === 0 && after.length === 0) return { summary: '' };
  return { summary: formatSemanticDiffChip(computeSemanticDiff(before.join('\n'), after.join('\n'))) };
}

/** One tool call as a mark on its lane; its result, once there is one, opens beneath it. */
export function toolBead(tool: ToolActivitySummary, lane: string): Extract<LaneEvent, { kind: 'bead' }> {
  const body = tool.status === 'running' ? '' : (tool.detail || tool.error || '');
  const diff = readDiff(tool.toolName, body);
  return {
    kind: 'bead',
    id: `tool:${tool.callId}`,
    lane,
    tool: tool.toolName,
    ...(tool.label !== tool.toolName ? { arg: tool.label } : {}),
    status: BEAD_STATUS[tool.status],
    ...(tool.finishedAt !== undefined ? { elapsedMs: Math.max(0, tool.finishedAt - tool.startedAt) } : {}),
    ...(diff ? { isDiff: true } : {}),
    ...(diff?.summary ? { diffSummary: diff.summary } : {}),
    ...(body ? { bodyLines: body.split('\n').filter(Boolean).slice(0, MAX_BODY_LINES) } : {}),
  };
}

export interface TurnTreePaintContext {
  readonly theme: TuiThemePalette;
  /** The theme's colors as text: some themes are a new object on every read. */
  readonly themeKey: string;
  readonly cols: number;
  readonly focus: WorkTreeFocusController;
  readonly syntaxHighlighter: SyntaxHighlighter;
  readonly noColor: boolean;
}

interface ProseRows {
  readonly width: number;
  readonly themeKey: string;
  readonly rows: readonly Line[];
}

/** Rendered prose by event, so a streaming reply re-renders only the row that is growing. */
let proseRows = new WeakMap<ProseEvent, ProseRows>();

/** Drop rendered prose when code highlighting becomes available. */
export function invalidateTreeProse(trees: Iterable<TurnTree>): void {
  proseRows = new WeakMap();
  for (const tree of trees) tree.version += 1;
}

function renderProse(ev: ProseEvent, width: number, ctx: TurnTreePaintContext): readonly Line[] {
  const cached = proseRows.get(ev);
  if (cached && cached.width === width && cached.themeKey === ctx.themeKey) return cached.rows;
  const text: MarkdownRow[] = ev.thinking !== undefined
    ? stripAllAnsi(ev.thinking).trim().split('\n').map((line) => ({ text: renderThinkingLine(line, ctx.theme, ctx.noColor).trimStart() }))
    : renderMarkdownRows((ev.markdown ?? '').replace(/\r\n?/g, '\n').trim(), ctx.theme, Math.max(20, width - 4), {
        syntaxHighlighter: ctx.syntaxHighlighter,
        inlineImages: false,
      });
  while (text.length > 1 && !stripDangerousAnsi(text.at(-1)!.text).trim()) text.pop();
  const rows = text.flatMap((line) => computeWrappedTranscriptRows(markdownToTranscriptRow(line, width), width).map((row) => row.line));
  proseRows.set(ev, { width, themeKey: ctx.themeKey, rows });
  return rows;
}

/** The turn's rows, repainted only when the turn, its folds or focus, the width or the theme changed. */
export function paintTurnTree(tree: TurnTree, ctx: TurnTreePaintContext): PaintedWorkTree {
  const key = `${tree.version}:${ctx.cols}:${ctx.focus.getRevision()}:${ctx.themeKey}`;
  if (tree.paintKey === key) return tree.painted;
  tree.painted = paintWorkTree({
    events: tree.events,
    width: ctx.cols,
    expandedIds: ctx.focus.getExpandedIds(),
    foldedIds: ctx.focus.getFoldedIds(),
    unfoldedIds: ctx.focus.getUnfoldedIds(),
    uncappedIds: ctx.focus.getUncappedIds(),
    focusedId: ctx.focus.getFocusedId(),
    isLight: isLightTuiTheme(ctx.theme),
    renderProse: (ev, width) => renderProse(ev, width, ctx),
  });
  tree.paintKey = key;
  return tree.painted;
}
