import { whyNotDone } from '@goodvibes/client-runtime';
import type { MessageRecord, ToolOutput } from '@goodvibes/contracts';
import { stripDangerousAnsi } from './ansi-sanitize.ts';
import type { Line } from './cell-grid.ts';
import { forgetPaintedBody, toolBodyText, type ToolBody } from './code-rows.ts';
import type { FarReply } from './offscreen-replies.ts';
import { LongMarkdown } from './large-markdown.ts';
import { renderMarkdownRows } from './renderer.ts';
import { EventCache, replyEvents, toolBody, type AgentWork, type Bead, type ReplyLook } from './reply-events.ts';
import type { SyntaxHighlighter } from './syntax-highlighter.ts';
import { isLongText } from './text-chunks.ts';
import { getThemeTokens, isLightTuiTheme, type TuiThemePalette } from './themes.ts';
import {
  forgetKeptRows,
  paintWorkTree,
  type LaneEvent,
  type PaintedWorkTree,
  type PaintedWorkTreeBlock,
  type ProseEvent,
  type TreeRow,
  type WorkTreeFocusController,
} from './work-tree.ts';
import { computeWrappedTranscriptRows, markdownToTranscriptRow } from './wrap-cache.ts';

/**
 * One reply that did more than write, drawn in the transcript where it happened: a header, its
 * prose and calls in order on one connected line, the lanes of its agents and workflows branching
 * off it, and the answer closing it. It is made from the session's messages whenever those changed.
 */
export interface TurnTree {
  /** The message it shows. */
  readonly id: string;
  events: readonly LaneEvent[];
  /** Bumped on every change so an unchanged tree is never repainted. */
  version: number;
  painted: PaintedWorkTree;
  paintKey: string;
  /** What calls gave back, by row, once it was fetched to be shown. */
  readonly bodies: Map<string, ToolBody>;
  /** Opened rows whose text is still to be fetched. */
  readonly wanted: Map<string, Bead>;
  /** Rows whose text could not be had when it was last asked for, why not, and whether they were open then. Opening one asks again. */
  readonly failed: Map<string, { readonly why: string; readonly wasOpen: boolean }>;
  /** Opened agents whose work is still to be fetched. */
  wantedAgents: readonly string[];
  /** When the rows that change by themselves were last drawn. */
  liveStep: number;
  readonly cache: EventCache;
  /** Its long texts, by event. */
  readonly longTexts: Map<string, LongMarkdown>;
  /** When more of the reply is read, once that takes long. */
  readsAgainAt?: number | undefined;
  /** It is far from the screen, and stands in the transcript as one group. Then it holds no rows of its own. */
  isFar: boolean;
  /** That group, as it was last made. */
  farGroup?: FarReply | undefined;
  /** Counts up whenever one is near the screen, so the highest was there last. */
  nearAt: number;
  /** What the events were made from. */
  source: {
    readonly message: MessageRecord;
    readonly look: ReplyLook;
    readonly uses: ReadonlyMap<string, AgentWork | undefined>;
    readonly missing: ReadonlyMap<string, string>;
    readonly agentsBefore: number | undefined;
  } | undefined;
}

export function createTurnTree(id: string): TurnTree {
  return {
    id,
    events: [],
    version: 0,
    painted: { lines: [], blocks: [] },
    paintKey: '',
    bodies: new Map(),
    wanted: new Map(),
    failed: new Map(),
    wantedAgents: [],
    liveStep: 0,
    cache: new EventCache(),
    longTexts: new Map(),
    isFar: false,
    nearAt: 0,
    source: undefined,
  };
}

const isSameWork = (a: AgentWork | undefined, b: AgentWork | undefined): boolean => a === b || (
  a !== undefined && b !== undefined
  && a.reply.length === b.reply.length && a.reply.every(({ message, thinking }, i) => message === b.reply[i]!.message && thinking === b.reply[i]!.thinking)
  && a.run === b.run && a.title === b.title && a.task === b.task && a.startedAt === b.startedAt && a.holds === b.holds && a.isUntold === b.isUntold && a.awayOn === b.awayOn
);

/** Bring a tree up to date with its message, and with the agents working for it. */
export function updateTurnTree(tree: TurnTree, message: MessageRecord, look: ReplyLook): void {
  const last = tree.source;
  if (last && last.message === message && last.look.thinking === look.thinking && last.look.showThinking === look.showThinking
    && last.look.isPast === look.isPast && last.look.model === look.model && last.look.programServers === look.programServers && last.look.startedBy === look.startedBy
    && last.look.waiting === look.waiting
    && (last.agentsBefore === undefined || last.agentsBefore === look.agentsOf?.(message.sessionId).length)
    && [...last.uses].every(([id, work]) => isSameWork(work, look.workOf(id)))) return;
  const { events, uses, missing, agentsBefore } = replyEvents(message, look, tree.cache);
  tree.events = events;
  tree.source = { message, look, uses, missing, agentsBefore };
  tree.version += 1;
}

/** What a call's row shows of its output, or without that what it knew of the call and why there is no more. */
function bodyWith(bead: Bead, text: string | undefined, why?: string): ToolBody | undefined {
  if (!bead.output) return undefined;
  const { info, error, plan } = bead.output;
  const notLoaded = 'The output of this call could not be loaded';
  const output: ToolOutput = text === undefined
    ? { kind: 'text', text: why === undefined ? `${notLoaded}.` : whyNotDone(notLoaded, why) }
    : { kind: info.kind, text, path: info.path, firstLine: info.firstLine };
  return toolBody(output, bead.status === 'error' || bead.status === 'warn', error, plan);
}

/** Keep the text of a call's output; without one, the daemon has none. */
export function keepToolText(tree: TurnTree, bead: Bead, text: string | undefined): void {
  const body = bodyWith(bead, text);
  if (!body) return;
  tree.bodies.set(bead.id, body);
  // A search asks for those of closed rows too, which look the same with it.
  if (tree.failed.delete(bead.id) || tree.wanted.has(bead.id)) tree.version += 1;
}

/** A call's output could not be had, for this reason. */
export function failToolText(tree: TurnTree, bead: Bead, why: string): void {
  tree.failed.set(bead.id, { why, wasOpen: tree.wanted.has(bead.id) });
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
    const failed = tree.failed.get(bead.id);
    const body = tree.bodies.get(bead.id) ?? bead.body ?? (failed ? bodyWith(bead, undefined, failed.why) : undefined);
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
  for (const tree of trees) if (!tree.isFar) tree.version += 1;
}

/** Give up the rows of a turn. They are painted again when they are needed. */
export function forgetRows(tree: TurnTree): void {
  if (!tree.paintKey) return;
  tree.painted = { lines: [], blocks: [] };
  tree.paintKey = '';
  for (const ev of tree.events) {
    forgetKeptRows(ev);
    if (ev.kind === 'row' || ev.kind === 'answer') proseRows.delete(ev);
    if ((ev.kind === 'row' || ev.kind === 'bead') && ev.body) forgetPaintedBody(ev.body);
  }
  for (const body of tree.bodies.values()) forgetPaintedBody(body);
}

function renderProse(ev: ProseEvent, width: number, ctx: TurnTreePaintContext, longTexts: Map<string, LongMarkdown>): readonly TreeRow[] {
  const cached = proseRows.get(ev);
  const expanded = ctx.focus.getExpandedIds();
  if (cached && cached.width === width && cached.themeKey === ctx.themeKey
    && [...cached.folds].every(([id, open]) => expanded.has(id) === open)) return cached.rows;
  const { theme, themeKey } = ctx;
  const columns = Math.max(20, width - 4);
  const options = { syntaxHighlighter: ctx.syntaxHighlighter, inlineImages: false, terminalBg: () => ctx.terminalBg };
  const markdown = ev.markdown ?? '';
  if (isLongText(markdown)) {
    const long = longTexts.get(ev.id) ?? new LongMarkdown(ev.id);
    longTexts.set(ev.id, long);
    return long.rows(markdown, { cols: width, columns, theme, themeKey, options: { ...options, isCodeOpen: (id) => expanded.has(id) } });
  }
  const folds = new Map<string, boolean>();
  const isCodeOpen = (id: string): boolean => {
    folds.set(id, expanded.has(id));
    return expanded.has(id);
  };
  const text = renderMarkdownRows(markdown.replace(/\r\n?/g, '\n').trim(), theme, columns, { ...options, isCodeOpen });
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
  const open = new Set<string>();
  tree.painted = paintWorkTree({
    tokens: getThemeTokens(ctx.theme),
    themeKey: ctx.themeKey,
    terminalBg: ctx.terminalBg,
    highlighter: ctx.syntaxHighlighter,
    bodyOf: (bead) => {
      const body = tree.bodies.get(bead.id) ?? bead.body;
      if (body || !bead.output) return body;
      open.add(bead.id);
      const failed = tree.failed.get(bead.id);
      if (failed?.wasOpen) return bodyWith(bead, undefined, failed.why);
      tree.failed.delete(bead.id);
      tree.wanted.set(bead.id, bead);
      return undefined;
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
    renderProse: (ev, width) => renderProse(ev, width, ctx, tree.longTexts),
  });
  for (const [id, { why, wasOpen }] of tree.failed) if (wasOpen && !open.has(id)) tree.failed.set(id, { why, wasOpen: false });
  // The row of an agent at work says what it does just now, also while it is closed.
  const working = new Set(tree.events.flatMap((ev) => (ev.kind === 'spawn' && ev.elapsedMs === undefined ? [ev.id] : [])));
  tree.wantedAgents = tree.painted.blocks.flatMap((b) => {
    const agentId = b.kind === 'lane' && (!b.folded || working.has(b.id)) ? tree.source?.missing.get(b.id) : undefined;
    return agentId ? [agentId] : [];
  });
  tree.paintKey = key;
  return tree.painted;
}
