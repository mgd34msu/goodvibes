import { describeToolOutput, diffOutput, type ToolActivitySummary, type ToolOutput } from '@goodvibes/contracts';
import type { Line } from './cell-grid.ts';
import { stripAllAnsi, stripDangerousAnsi } from './ansi-sanitize.ts';
import { toolBodyText, type ToolBody } from './code-rows.ts';
import { renderThinkingLine } from './compositor.ts';
import type { MarkdownRow } from './markdown-table.ts';
import { renderMarkdownRows } from './renderer.ts';
import type { SyntaxHighlighter } from './syntax-highlighter.ts';
import { getThemeTokens, isLightTuiTheme, type TuiThemePalette } from './themes.ts';
import { describeResult, describeTool, failedExit, fitsOnRow, formatElapsed, resultCount, toolGroup, type ResultPart } from './tool-words.ts';
import {
  paintWorkTree,
  type BeadStatus,
  type LaneEvent,
  type PaintedWorkTree,
  type PaintedWorkTreeBlock,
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
  /** What calls gave back, by row, once it was fetched to be shown. */
  readonly bodies: Map<string, ToolBody>;
  /** Opened rows whose text is still to be fetched. */
  readonly wanted: Map<string, Bead>;
  /** When the rows that change by themselves were last drawn. */
  liveStep: number;
}

export type TurnOutcome = 'completed' | 'failed' | 'cancelled';

const SPINE = 'spine';
/** Events one turn keeps; past it the oldest rows after the header go first. */
const MAX_TURN_EVENTS = 500;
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
    bodies: new Map(),
    wanted: new Map(),
    liveStep: 0,
  };
  writeHead(tree, 'working');
  return tree;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function writeHead(tree: TurnTree, state: 'working' | TurnOutcome, endedAt?: number): void {
  let tools = 0;
  let failed = 0;
  let agents = 0;
  for (const ev of tree.events) {
    if (ev.kind === 'spawn') agents += 1;
    if (ev.kind !== 'bead' || ev.lane !== SPINE) continue;
    tools += 1;
    if (ev.status === 'error' || ev.status === 'warn') failed += 1;
  }
  const label = [
    tree.model,
    state === 'completed' ? undefined : state,
    tools > 0 ? plural(tools, 'tool') : undefined,
    failed > 0 ? `${failed} failed` : undefined,
    agents > 0 ? plural(agents, 'agent') : undefined,
    endedAt !== undefined ? formatElapsed(endedAt - tree.startedAt) : undefined,
  ].filter(Boolean).join(' · ');
  tree.events[0] = { kind: 'head', id: `turn:${tree.id}`, label, ...(state === 'working' ? { startedAt: tree.startedAt } : {}) };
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

/** Calls still running in a lane that has ended never get a result. */
export function cancelRunningBeads(tree: TurnTree, lane: string): void {
  tree.events.forEach((ev, i) => {
    if (ev.kind !== 'bead' || ev.lane !== lane || ev.status !== 'running') return;
    tree.events[i] = { ...ev, status: 'cancelled', result: [{ text: 'cancelled', tone: 'plain' }] };
  });
  tree.version += 1;
}

/** Close the turn: the prose after the last tool call becomes the answer, and nothing is left running. */
export function finishTurnTree(tree: TurnTree, outcome: TurnOutcome, endedAt: number, content?: string): void {
  cancelRunningBeads(tree, SPINE);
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

type Bead = Extract<LaneEvent, { kind: 'bead' }>;

/** What an opened call shows, given the text it gave back. */
function toolBody(output: ToolOutput, tool: Pick<ToolActivitySummary, 'status'>, error: string): ToolBody {
  const failed = tool.status === 'error';
  // The row says the exit code already.
  const text = failed ? output.text.replace(/^Exit code \d+(?:\n|$)/, '') : output.text;
  const why = failed ? error.trim() : '';
  const isSaid = !why || /^(?:Exited with|Exit) code \d+$/.test(why) || output.text.includes(why);
  return { ...output, text, ...(failed ? { failed } : {}), ...(isSaid ? {} : { error: why }) };
}

/** One tool call as a mark on its lane; what it gave back, once it ended, opens beneath it. */
export function toolBead(tool: ToolActivitySummary, lane: string, from?: { readonly sessionId: string; readonly turnId: string }): Bead {
  const detail = tool.detail ?? '';
  const error = tool.error ?? '';
  const ended = tool.status !== 'running';
  // Sessions from before outputs were kept only have the summary; it may be a short diff.
  const kept: ToolOutput = tool.output ? { kind: 'text', text: '' } : diffOutput([{ path: '', hunks: detail }]) ?? { kind: 'text', text: detail };
  const info = tool.output ?? describeToolOutput(kept);
  const body = toolBody(kept, tool, error);
  const output = ended && from && tool.output && tool.output.lines > 0 ? { ...from, callId: tool.callId, info: tool.output, error } : undefined;
  const opens = ended && (output !== undefined || body.text.trim() !== '' || body.error !== undefined);
  // Edits show what they changed, and failures why, unless the row has said all of it.
  const opensItself = opens && (info.kind === 'diff'
    || (tool.status === 'error' && (output !== undefined || body.text.trim() !== '' || !fitsOnRow(error))));
  const words = describeTool(tool.toolName, tool.label);
  const group = toolGroup(tool.toolName);
  const count = !group || tool.status !== 'done' ? undefined
    : group === 'read' && info.kind === 'code' ? info.lines : resultCount(group, detail);
  const { added = 0, removed = 0 } = info;
  const changed: ResultPart[] = [
    ...(added > 0 ? [{ text: `+${added}`, tone: 'added' } as const] : []),
    ...(removed > 0 ? [{ text: `${added > 0 ? ' ' : ''}−${removed}`, tone: 'removed' } as const] : []),
  ];
  return {
    kind: 'bead',
    id: `tool:${tool.callId}`,
    lane,
    tool: words.done,
    doing: words.doing,
    ...(words.arg ? { arg: words.arg } : {}),
    // A command that ran and said no is a warning; a call that could not be made is a failure.
    status: tool.status === 'error' && failedExit(detail) ? 'warn' : BEAD_STATUS[tool.status],
    startedAt: tool.startedAt,
    ...(tool.status !== 'running'
      ? { result: tool.status === 'done' && changed.length > 0 ? changed : describeResult(tool.toolName, words.arg, tool.status, detail, error, tool.output) }
      : {}),
    ...(group ? { group } : {}),
    ...(count !== undefined ? { count } : {}),
    ...(tool.finishedAt !== undefined ? { elapsedMs: Math.max(0, tool.finishedAt - tool.startedAt) } : {}),
    ...(output ? { output } : {}),
    ...(opens && !output ? { body } : {}),
    ...(opensItself ? { opensItself } : {}),
  };
}

/** Keep the text of a call's output, or without one what its row knew of it. */
export function keepToolText(tree: TurnTree, bead: Bead, text: string | undefined): void {
  if (!bead.output) return;
  const { info, error } = bead.output;
  const status = bead.status === 'error' || bead.status === 'warn' ? 'error' : 'done';
  const output: ToolOutput = text === undefined
    ? { kind: 'text', text: 'The output of this call could not be loaded.' }
    : { kind: info.kind, text, path: info.path, firstLine: info.firstLine };
  tree.bodies.set(bead.id, toolBody(output, { status }, error));
  tree.version += 1;
}

/** The calls a selected row stands for. */
export function beadsOfBlock(trees: readonly TurnTree[], block: PaintedWorkTreeBlock): ReadonlyArray<{ readonly tree: TurnTree; readonly bead: Bead }> {
  const ids = new Set([block.id, ...(block.members ?? [])]);
  return trees.flatMap((tree) => tree.events.flatMap((bead) => (bead.kind === 'bead' && ids.has(bead.id) ? [{ tree, bead }] : [])));
}

/** What copying a call gives: a file's text or the changed code alone, and for anything else what was asked and what came back. */
export function copyableText(calls: ReadonlyArray<{ readonly tree: TurnTree; readonly bead: Bead }>): string {
  return calls.map(({ tree, bead }) => {
    const body = tree.bodies.get(bead.id) ?? bead.body;
    const text = body ? toolBodyText(body) : '';
    const title = bead.tool === 'Ran' && bead.arg ? bead.arg : [bead.tool, bead.arg].filter(Boolean).join(' ');
    if (body && body.kind !== 'text' && calls.length === 1) return text;
    return [title, text].filter(Boolean).join('\n');
  }).join('\n\n');
}

export interface TurnTreePaintContext {
  readonly theme: TuiThemePalette;
  /** The theme's and terminal's colors as text: some themes are a new object on every read. */
  readonly themeKey: string;
  readonly terminalBg?: string | undefined;
  readonly cols: number;
  readonly focus: WorkTreeFocusController;
  readonly syntaxHighlighter: SyntaxHighlighter;
  readonly noColor: boolean;
  /** The time running calls are drawn at. */
  readonly now: number;
}

/** Running marks turn and times count this often. */
const LIVE_STEP_MS = 100;

interface ProseRows {
  readonly width: number;
  readonly themeKey: string;
  readonly rows: readonly Line[];
  /** Long code in it, and whether that was unfolded. */
  readonly folds: ReadonlyMap<string, boolean>;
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
  const expanded = ctx.focus.getExpandedIds();
  if (cached && cached.width === width && cached.themeKey === ctx.themeKey
    && [...cached.folds].every(([id, open]) => expanded.has(id) === open)) return cached.rows;
  const folds = new Map<string, boolean>();
  const isCodeOpen = (id: string): boolean => {
    folds.set(id, expanded.has(id));
    return expanded.has(id);
  };
  const text: MarkdownRow[] = ev.thinking !== undefined
    ? stripAllAnsi(ev.thinking).trim().split('\n').map((line) => ({ text: renderThinkingLine(line, ctx.theme, ctx.noColor).trimStart() }))
    : renderMarkdownRows((ev.markdown ?? '').replace(/\r\n?/g, '\n').trim(), ctx.theme, Math.max(20, width - 4), {
        syntaxHighlighter: ctx.syntaxHighlighter,
        inlineImages: false,
        isCodeOpen,
        terminalBg: () => ctx.terminalBg,
      });
  while (text.length > 1 && !stripDangerousAnsi(text.at(-1)!.text).trim()) text.pop();
  const rows = text.flatMap((line) => computeWrappedTranscriptRows(markdownToTranscriptRow(line, width), width).map((row) => row.line));
  proseRows.set(ev, { width, themeKey: ctx.themeKey, rows, folds });
  return rows;
}

/**
 * The turn's rows, repainted only when the turn, its folds or focus, the width or the theme
 * changed. In between, only the rows of running calls are drawn again.
 */
export function paintTurnTree(tree: TurnTree, ctx: TurnTreePaintContext): PaintedWorkTree {
  const key = `${tree.version}:${ctx.cols}:${ctx.focus.getRevision()}:${ctx.themeKey}`;
  const step = Math.floor(ctx.now / LIVE_STEP_MS);
  if (tree.paintKey === key) {
    const { live } = tree.painted;
    if (!live || live.length === 0 || tree.liveStep === step) return tree.painted;
    const lines = [...tree.painted.lines];
    for (const { row, draw } of live) lines[row] = draw(ctx.now);
    tree.painted = { ...tree.painted, lines };
    tree.liveStep = step;
    return tree.painted;
  }
  tree.liveStep = step;
  tree.wanted.clear();
  tree.painted = paintWorkTree({
    tokens: getThemeTokens(ctx.theme),
    themeKey: ctx.themeKey,
    terminalBg: ctx.terminalBg,
    highlighter: ctx.syntaxHighlighter,
    bodyOf: (bead) => {
      const body = tree.bodies.get(bead.id) ?? bead.body;
      if (!body && bead.output) tree.wanted.set(bead.id, bead);
      return body;
    },
    now: ctx.now,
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
