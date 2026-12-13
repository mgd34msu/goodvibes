import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import { createEmptyCell, stringToLine, type Line, type SurfaceLayer } from './cell-grid.ts';
import type { BookmarkRecord } from './selection-clipboard.ts';
import { formatSemanticDiffChip, type SemanticDiffSummary } from './semantic-diff.ts';
import { getDisplayWidth, truncateDisplay } from './width.ts';

/**
 * Dedicated TUI workspace modals built on the 2D `SurfaceLayer` modal kit
 * (86% width max 124 cols, 8% top, `▄`/`▀` cap rows, 4-col padding, `✦` title + `esc` keycap,
 * background screen dimming):
 * 1. Context Inspector
 * 2. Compaction Preview & History
 * 3. Changes / Diff Review
 * 4. Bookmarks
 * 5. MCP Workspace
 * 6. Model Workspace (grouped by provider / family / pricingTier / qualityTier)
 * 7. Onboarding Wizard (`/setup`)
 *
 * Lifted from `main@0793f5bee:terminal-shell/src/*-{modal,inspector,preview,workspace,wizard}.ts`.
 */

export interface SurfaceModalBuildOptions {
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly bodyLines: readonly string[];
  readonly footerHint?: string | undefined;
  readonly isLight?: boolean | undefined;
}

export function computeModalBodyHeight(rows: number): number {
  const topY = Math.max(1, Math.floor(rows * 0.08));
  return Math.max(4, rows - topY * 2 - 6);
}

function computeListWindow(
  total: number,
  selectedIndex: number,
  maxVisible: number,
): { readonly clamped: number; readonly start: number; readonly end: number } {
  if (total <= 0) return { clamped: 0, start: 0, end: 0 };
  const clamped = Math.max(0, Math.min(total - 1, selectedIndex));
  const cap = Math.max(1, maxVisible);
  if (total <= cap) return { clamped, start: 0, end: total };
  const half = Math.floor(cap / 2);
  let start = Math.max(0, clamped - half);
  if (start + cap > total) start = Math.max(0, total - cap);
  return { clamped, start, end: Math.min(total, start + cap) };
}

/**
 * Construct a dimmed centered `SurfaceLayer` matching `main`'s modal chrome:
 * 86% width (max 124), 8% top, half-block `▄`/`▀` cap rows preserving dimmed bg, 4-col side padding.
 */
function sanitizeModalInput(text: string): string {
  return stripAllAnsi(text).replace(/[\r\n\t]+/g, ' ');
}

export function buildSurfaceModalLayer(opts: SurfaceModalBuildOptions): SurfaceLayer {
  const modalWidth = Math.min(opts.cols, Math.max(36, Math.min(124, Math.floor(opts.cols * 0.86), opts.cols - 4)));
  const topY = Math.max(1, Math.floor(opts.rows * 0.08));
  const maxBodyRows = computeModalBodyHeight(opts.rows);
  const innerWidth = Math.max(4, modalWidth - 8);
  const panelBg = opts.isLight ? '#f6f8fa' : '#161b22';
  const accentFg = opts.isLight ? '#0969da' : '#58a6ff';
  const mutedFg = opts.isLight ? '#57606a' : '#8b949e';

  const makePanelRow = (ansiContent: string): Line => {
    const pad = '    ';
    const line = stringToLine(`${pad}${ansiContent}`, { width: modalWidth, chrome: true });
    for (const c of line) {
      if (!c.bg) c.bg = panelBg;
    }
    return line;
  };

  // Top & bottom half-block caps (`▄` / `▀`) leave `bg: ''` so underlying dimmed screen blends seamlessly
  const capRow = (glyph: string): Line =>
    Array.from({ length: modalWidth }, () => ({
      ...createEmptyCell(),
      char: glyph,
      fg: panelBg,
      bg: '',
      chrome: true,
    }));

  const hexToFg = (hex: string, bold = false): string => {
    const r = Number.parseInt(hex.slice(1, 3), 16);
    const g = Number.parseInt(hex.slice(3, 5), 16);
    const b = Number.parseInt(hex.slice(5, 7), 16);
    return `\x1b[${bold ? '1;' : ''}38;2;${r};${g};${b}m`;
  };
  const accentSgr = hexToFg(accentFg, true);
  const mutedSgr = hexToFg(mutedFg, false);

  const lines: Line[] = [];
  lines.push(capRow('▄'));
  const escTag = 'esc';
  const safeTitle = sanitizeDisplayText(opts.title);
  const safeSubtitle = opts.subtitle ? sanitizeDisplayText(opts.subtitle) : '';
  const maxTitleWidth = Math.max(1, innerWidth - escTag.length - 1);
  const titleText = truncateDisplay(`✦ ${safeTitle}${safeSubtitle ? `  ${safeSubtitle}` : ''}`, maxTitleWidth);
  const titleWidth = getDisplayWidth(titleText);
  if (innerWidth >= titleWidth + 1 + escTag.length) {
    const titleGap = innerWidth - titleWidth - escTag.length;
    lines.push(makePanelRow(`${accentSgr}${titleText}\x1b[0m${' '.repeat(titleGap)}${mutedSgr}${escTag}\x1b[0m`));
  } else {
    lines.push(makePanelRow(`${accentSgr}${truncateDisplay(titleText, innerWidth)}\x1b[0m`));
  }
  lines.push(makePanelRow(`${mutedSgr}${'─'.repeat(innerWidth)}\x1b[0m`));

  const clippedBody = opts.bodyLines.slice(0, maxBodyRows);
  for (const b of clippedBody) {
    lines.push(makePanelRow(truncateDisplay(b, innerWidth)));
  }

  lines.push(makePanelRow(`${mutedSgr}${'─'.repeat(innerWidth)}\x1b[0m`));
  const hint = opts.footerHint ?? '↑/↓ navigate · Enter select · Esc close';
  lines.push(makePanelRow(`${mutedSgr}${truncateDisplay(hint, innerWidth)}\x1b[0m`));
  lines.push(capRow('▀'));

  const x = Math.max(0, Math.floor((opts.cols - modalWidth) / 2));
  const y = Math.max(0, Math.min(opts.rows - lines.length, topY));
  return { x, y, lines, dim: true };
}

// ---------------------------------------------------------------------------
// 1. Context Inspector Modal
// ---------------------------------------------------------------------------

export interface ContextMessageSummary {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly label: string;
  readonly tokens: number;
}

export function contextInspectorHeaderLines(warnCompact: boolean): number {
  return warnCompact ? 4 : 3;
}

export function computeContextInspectorMaxScrollBack(
  messageCount: number,
  maxBodyRows: number,
  warnCompact: boolean,
): number {
  const visibleRows = Math.max(1, maxBodyRows - contextInspectorHeaderLines(warnCompact));
  return Math.max(0, messageCount - visibleRows);
}

export function buildContextInspectorModal(input: {
  readonly messages: readonly ContextMessageSummary[];
  readonly contextWindow: number;
  readonly systemTokens: number;
  readonly toolSchemaTokens: number;
  readonly lastRequestTokens?: number | undefined;
  readonly scrollBack?: number | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
}): SurfaceLayer {
  const totalMsgTokens = input.messages.reduce((a, m) => a + m.tokens, 0);
  const totalTokens = input.systemTokens + input.toolSchemaTokens + totalMsgTokens;
  const pct = input.contextWindow > 0 ? (totalTokens / input.contextWindow) * 100 : 0;
  const warnCompact = pct >= 80;

  const body: string[] = [
    `Total: ${totalTokens.toLocaleString()} / ${input.contextWindow.toLocaleString()} tokens (${pct.toFixed(1)}%)${input.lastRequestTokens ? ` · last req ${input.lastRequestTokens.toLocaleString()}` : ''}`,
    `Breakdown: system ${input.systemTokens.toLocaleString()} · tools ${input.toolSchemaTokens.toLocaleString()} · messages ${totalMsgTokens.toLocaleString()}`,
    ...(warnCompact ? ['\x1b[38;5;221m▲ Context >= 80% full — run /compact to reclaim window headroom.\x1b[0m'] : []),
    '',
  ];

  // Opens scrolled to newest messages (`scrollBack = 0` shows tail) with strict upper clamp
  const maxBodyRows = computeModalBodyHeight(input.rows);
  const visibleRows = Math.max(1, maxBodyRows - contextInspectorHeaderLines(warnCompact));
  const maxScrollBack = computeContextInspectorMaxScrollBack(input.messages.length, maxBodyRows, warnCompact);
  const scrollBack = Math.max(0, Math.min(maxScrollBack, input.scrollBack ?? 0));
  const end = Math.max(0, input.messages.length - scrollBack);
  const start = Math.max(0, end - visibleRows);
  for (let i = start; i < end; i += 1) {
    const m = input.messages[i]!;
    const share = input.contextWindow > 0 ? (m.tokens / input.contextWindow) * 100 : 0;
    const heavy = share >= 10;
    const prefix = heavy ? '\x1b[38;5;203m● ' : '  ';
    body.push(`${prefix}#${i + 1} [${sanitizeDisplayText(m.role)}] ${sanitizeDisplayText(m.label)} — ${m.tokens.toLocaleString()} tok (${share.toFixed(1)}%)${heavy ? '\x1b[0m' : ''}`);
  }
  return buildSurfaceModalLayer({
    title: 'Context Inspector',
    subtitle: `${input.messages.length} messages`,
    cols: input.cols,
    rows: input.rows,
    bodyLines: body,
    footerHint: '↑/↓ scroll older/newer · /compact to compact · Esc close',
    isLight: input.isLight,
  });
}

// ---------------------------------------------------------------------------
// 2. Compaction Preview & History Modal
// ---------------------------------------------------------------------------

export interface CompactionHistoryEntry {
  readonly snapshotId: string;
  readonly createdAt: string;
  readonly trigger: 'auto' | 'manual';
  readonly beforeMessages: number;
  readonly afterMessages: number;
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly qualityGrade?: 'A' | 'B' | 'C' | 'D' | 'F' | undefined;
  readonly qualityScore?: number | undefined;
}

export function buildCompactionModal(input: {
  readonly entries: readonly CompactionHistoryEntry[];
  readonly selectedIndex: number;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
}): SurfaceLayer {
  const body: string[] = [];
  if (input.entries.length === 0) {
    body.push('No compaction snapshots recorded in this session yet.');
  } else {
    const maxBodyRows = computeModalBodyHeight(input.rows);
    const hasScrollHints = input.entries.length > maxBodyRows;
    const budget = Math.max(1, maxBodyRows - (hasScrollHints ? 2 : 0));
    const win = computeListWindow(input.entries.length, input.selectedIndex, budget);
    if (win.start > 0) body.push(`\x1b[38;5;244m  ↑ ${win.start} older above\x1b[0m`);
    for (let idx = win.start; idx < win.end; idx += 1) {
      const e = input.entries[idx]!;
      const savingsPct = e.beforeTokens > 0 ? Math.round(((e.beforeTokens - e.afterTokens) / e.beforeTokens) * 100) : 0;
      const gradeStr = e.qualityGrade
        ? ` · grade ${e.qualityGrade}${e.qualityScore !== undefined ? ` (${Math.round(e.qualityScore * 100)}%)` : ''}`
        : '';
      const sel = idx === win.clamped ? '▸ ' : '  ';
      body.push(
        `${sel}[${e.trigger}] ${sanitizeDisplayText(e.snapshotId).slice(0, 12)} · ${e.beforeMessages}→${e.afterMessages} msgs · -${savingsPct}% (${e.beforeTokens}→${e.afterTokens} tok)${gradeStr}`,
      );
    }
    if (win.end < input.entries.length) {
      body.push(`\x1b[38;5;244m  ↓ ${input.entries.length - win.end} more below\x1b[0m`);
    }
  }
  return buildSurfaceModalLayer({
    title: 'Compaction Preview & History',
    subtitle: `${input.entries.length} snapshots`,
    cols: input.cols,
    rows: input.rows,
    bodyLines: body,
    footerHint: '↑/↓ select snapshot · Enter restore pre-compaction snapshot · Esc close',
    isLight: input.isLight,
  });
}

// ---------------------------------------------------------------------------
// 3. Changes / Diff Review Modal
// ---------------------------------------------------------------------------

export type ChangesViewScope = 'session' | 'working' | 'staged' | 'head';

export interface ChangedFileEntry {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  readonly staged?: boolean | undefined;
  readonly reviewed?: boolean | undefined;
  readonly semanticDiff?: SemanticDiffSummary | undefined;
  readonly hunks?: readonly string[] | undefined;
  readonly firstHunkPatch?: string | undefined;
}

export function buildSteerMessageFromReviewComments(
  comments: ReadonlyArray<{ readonly path: string; readonly line?: number | undefined; readonly comment: string }>,
): string {
  if (comments.length === 0) return '';
  return [
    'Please address these diff review comments:',
    ...comments.map((c, i) => `${i + 1}. ${c.path}${c.line ? `:${c.line}` : ''} — ${c.comment}`),
  ].join('\n');
}

export function buildChangesModal(input: {
  readonly mode: 'workspace' | 'preview';
  readonly scope: ChangesViewScope;
  readonly files: readonly ChangedFileEntry[];
  readonly selectedIndex: number;
  readonly recentCommits?: readonly string[] | undefined;
  readonly commentDraft?: string | undefined;
  readonly commitDraft?: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
}): SurfaceLayer {
  const maxBodyRows = computeModalBodyHeight(input.rows);
  const body: string[] = [
    `Scope: [${input.scope}] (press v to cycle session | working | staged | head) · ${input.files.length} file(s)`,
    '',
  ];
  const clamped = input.files.length > 0 ? Math.max(0, Math.min(input.files.length - 1, input.selectedIndex)) : 0;
  const active = input.files[clamped];
  const extraRows =
    (active?.hunks?.length ? Math.min(6, active.hunks.length) + 1 : 0)
    + (input.commentDraft !== undefined ? 2 : 0)
    + (input.commitDraft !== undefined ? 2 : 0)
    + (input.recentCommits && input.recentCommits.length > 0 ? Math.min(3, input.recentCommits.length) + 2 : 0);
  const fileListBudget = Math.max(3, maxBodyRows - body.length - extraRows);
  const win = computeListWindow(input.files.length, clamped, Math.max(1, fileListBudget - (input.files.length > fileListBudget ? 2 : 0)));
  if (win.start > 0) body.push(`\x1b[38;5;244m  ↑ ${win.start} file(s) above\x1b[0m`);
  for (let i = win.start; i < win.end; i += 1) {
    const f = input.files[i]!;
    const mark = i === win.clamped ? '▸' : ' ';
    const rev = f.reviewed ? '✓' : ' ';
    const stg = f.staged ? '[S]' : '   ';
    const chip = f.semanticDiff ? sanitizeDisplayText(formatSemanticDiffChip(f.semanticDiff)) : '';
    body.push(`${mark} ${rev} ${stg} ${sanitizeDisplayText(f.path)} (+${f.added}/-${f.removed})${chip ? `  · ${chip}` : ''}`);
  }
  if (win.end < input.files.length) {
    body.push(`\x1b[38;5;244m  ↓ ${input.files.length - win.end} file(s) below\x1b[0m`);
  }
  if (active?.hunks?.length) {
    body.push('', ...active.hunks.slice(0, 6).map((h) => sanitizeModalInput(h)));
  }
  if (input.commentDraft !== undefined) {
    body.push('', `Review comment draft: ${sanitizeModalInput(input.commentDraft)}`);
  }
  if (input.commitDraft !== undefined) {
    body.push('', `Commit draft: ${sanitizeModalInput(input.commitDraft)}`);
  }
  if (input.recentCommits && input.recentCommits.length > 0) {
    body.push('', 'Recent commits:', ...input.recentCommits.slice(0, 3).map((c) => `  ${sanitizeDisplayText(c)}`));
  }
  return buildSurfaceModalLayer({
    title: input.mode === 'preview' ? 'Diff Preview' : 'Changes & Diff Review',
    subtitle: input.scope,
    cols: input.cols,
    rows: input.rows,
    bodyLines: body,
    footerHint: input.mode === 'preview'
      ? '↑/↓ inspect · Enter confirm · Esc close'
      : 'v scope · s stage · r revert · m reviewed · c comment · g commit · e $EDITOR · Esc close',
    isLight: input.isLight,
  });
}

// ---------------------------------------------------------------------------
// 4. Bookmarks Modal
// ---------------------------------------------------------------------------

export function filterBookmarks(items: readonly BookmarkRecord[], query: string): BookmarkRecord[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  return items.filter((b) => b.key.toLowerCase().includes(q) || b.label.toLowerCase().includes(q));
}

export function buildBookmarksModal(input: {
  readonly items: readonly BookmarkRecord[];
  readonly query: string;
  readonly selectedIndex: number;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
}): SurfaceLayer {
  const filtered = filterBookmarks(input.items, input.query);
  const body: string[] = [
    `> ${sanitizeModalInput(input.query) || 'Type to filter bookmarks by key or label...'}`,
    '',
  ];
  if (filtered.length === 0) {
    body.push('No bookmarks match.');
  } else {
    const maxBodyRows = computeModalBodyHeight(input.rows);
    const listBudget = Math.max(1, maxBodyRows - body.length);
    const win = computeListWindow(filtered.length, input.selectedIndex, Math.max(1, listBudget - (filtered.length > listBudget ? 2 : 0)));
    if (win.start > 0) body.push(`\x1b[38;5;244m  ↑ ${win.start} above\x1b[0m`);
    for (let idx = win.start; idx < win.end; idx += 1) {
      const b = filtered[idx]!;
      const sel = idx === win.clamped ? '▸ ' : '  ';
      body.push(`${sel}${sanitizeDisplayText(b.label)} [${sanitizeDisplayText(b.key)}]${b.savedPath ? ' (saved)' : ''}`);
    }
    if (win.end < filtered.length) body.push(`\x1b[38;5;244m  ↓ ${filtered.length - win.end} below\x1b[0m`);
  }
  return buildSurfaceModalLayer({
    title: 'Bookmarks',
    subtitle: `${filtered.length}/${input.items.length}`,
    cols: input.cols,
    rows: input.rows,
    bodyLines: body,
    footerHint: '↑/↓ navigate · Enter open saved file · Del remove · Esc close',
    isLight: input.isLight,
  });
}

// ---------------------------------------------------------------------------
// 5. MCP Workspace Modal
// ---------------------------------------------------------------------------

export interface McpWorkspaceServerEntry {
  readonly id: string;
  readonly scope: 'project' | 'global';
  readonly transport: 'stdio' | 'http' | 'sse';
  readonly status: 'connected' | 'disconnected' | 'error';
  readonly toolCount: number;
  readonly target: string;
}

export function buildMcpWorkspaceModal(input: {
  readonly mode: 'browse' | 'form';
  readonly servers: readonly McpWorkspaceServerEntry[];
  readonly query: string;
  readonly selectedIndex: number;
  readonly confirmRemoveId?: string | undefined;
  readonly form?: {
    readonly name: string;
    readonly scope: 'project' | 'global';
    readonly transport: 'stdio' | 'http' | 'sse';
    readonly target: string;
    readonly focusedField?: 0 | 1 | 2 | 3 | undefined;
    readonly editingId?: string | undefined;
  } | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
}): SurfaceLayer {
  const body: string[] = [];
  if (input.mode === 'form' && input.form) {
    const fIdx = input.form.focusedField ?? 0;
    const rowsSpec: ReadonlyArray<{ readonly idx: number; readonly label: string; readonly val: string }> = [
      { idx: 0, label: 'Name', val: sanitizeModalInput(input.form.name) || '(required)' },
      { idx: 1, label: 'Scope', val: `${input.form.scope}  (Space/←/→: project | global)` },
      { idx: 2, label: 'Transport', val: `${input.form.transport}  (Space/←/→: stdio | http | sse)` },
      { idx: 3, label: 'Command/URL', val: sanitizeModalInput(input.form.target) || '(required)' },
    ];
    for (const r of rowsSpec) {
      const active = r.idx === fIdx;
      const prefix = active ? '\x1b[1;38;5;44m▸ ' : '  ';
      const suffix = active ? '\x1b[0m' : '';
      body.push(`${prefix}${r.label.padEnd(12, ' ')} ${r.val}${suffix}`);
    }
    body.push(
      '',
      input.form.editingId
        ? `Editing server "${sanitizeDisplayText(input.form.editingId)}". Press Enter to update & reload MCP runtime live.`
        : 'Press Enter to save & reload MCP runtime live.',
    );
  } else {
    const q = input.query.trim().toLowerCase();
    const filtered = q
      ? input.servers.filter((s) => s.id.toLowerCase().includes(q) || s.target.toLowerCase().includes(q))
      : input.servers;
    body.push(`> ${sanitizeModalInput(input.query) || 'Filter MCP servers...'}`, '');
    if (filtered.length === 0) {
      body.push('No MCP servers configured. Press a to add one.');
    } else {
      const maxBodyRows = computeModalBodyHeight(input.rows);
      const reserve = input.confirmRemoveId ? 2 : 0;
      const listBudget = Math.max(1, maxBodyRows - body.length - reserve);
      const win = computeListWindow(filtered.length, input.selectedIndex, Math.max(1, listBudget - (filtered.length > listBudget ? 2 : 0)));
      if (win.start > 0) body.push(`\x1b[38;5;244m  ↑ ${win.start} above\x1b[0m`);
      for (let idx = win.start; idx < win.end; idx += 1) {
        const s = filtered[idx]!;
        const dot = s.status === 'connected' ? '●' : s.status === 'error' ? '✕' : '○';
        body.push(`${idx === win.clamped ? '▸' : ' '} ${dot} ${sanitizeDisplayText(s.id)} (${s.transport}/${s.scope}) · ${s.toolCount} tools · ${sanitizeDisplayText(s.target)}`);
      }
      if (win.end < filtered.length) body.push(`\x1b[38;5;244m  ↓ ${filtered.length - win.end} below\x1b[0m`);
    }
    if (input.confirmRemoveId) {
      body.push('', `\x1b[38;5;203mRemove MCP server "${sanitizeDisplayText(input.confirmRemoveId)}"? Press y to confirm, n to cancel.\x1b[0m`);
    }
  }
  return buildSurfaceModalLayer({
    title: 'MCP Workspace',
    subtitle: `${input.servers.length} servers`,
    cols: input.cols,
    rows: input.rows,
    bodyLines: body,
    footerHint: input.mode === 'form'
      ? 'Tab next field · Enter save & reload · Esc back'
      : 'a add · e edit · d remove · r reload runtime · Esc close',
    isLight: input.isLight,
  });
}

// ---------------------------------------------------------------------------
// 6. Model Workspace Modal
// ---------------------------------------------------------------------------

export type ModelGroupBy = 'provider' | 'family' | 'pricingTier' | 'qualityTier';
export type ModelCategoryFilter = 'all' | 'free' | 'paid' | 'subscription';

export interface ModelCatalogEntry {
  readonly id: string;
  readonly provider: string;
  readonly family?: string | undefined;
  readonly pricingTier?: 'free' | 'budget' | 'standard' | 'premium' | 'subscription' | undefined;
  readonly qualityTier?: 'frontier' | 'strong' | 'fast' | undefined;
  readonly contextWindow?: number | undefined;
  readonly available: boolean;
  readonly pinned?: boolean | undefined;
  readonly recent?: boolean | undefined;
}

export interface GroupedModelSection {
  readonly title: string;
  readonly models: readonly ModelCatalogEntry[];
}

export function groupModelCatalog(
  models: readonly ModelCatalogEntry[],
  opts: {
    readonly query?: string | undefined;
    readonly categoryFilter?: ModelCategoryFilter | undefined;
    readonly availableOnly?: boolean | undefined;
    readonly groupBy?: ModelGroupBy | undefined;
  },
): GroupedModelSection[] {
  const q = (opts.query ?? '').trim().toLowerCase();
  const cat = opts.categoryFilter ?? 'all';
  const filtered = models.filter((m) => {
    if (opts.availableOnly && !m.available) return false;
    if (cat === 'free' && m.pricingTier !== 'free') return false;
    if (cat === 'subscription' && m.pricingTier !== 'subscription') return false;
    if (cat === 'paid' && (m.pricingTier === 'free' || m.pricingTier === 'subscription')) return false;
    if (q && !m.id.toLowerCase().includes(q) && !m.provider.toLowerCase().includes(q)) return false;
    return true;
  });

  const sections: GroupedModelSection[] = [];
  const pinned = filtered.filter((m) => m.pinned);
  const recent = filtered.filter((m) => !m.pinned && m.recent);
  if (pinned.length > 0) sections.push({ title: 'Pinned', models: pinned });
  if (recent.length > 0) sections.push({ title: 'Recent', models: recent });

  const groupBy = opts.groupBy ?? 'provider';
  const buckets = new Map<string, ModelCatalogEntry[]>();
  const uncataloged: ModelCatalogEntry[] = [];
  for (const m of filtered) {
    if (m.pinned || m.recent) continue;
    const key =
      groupBy === 'provider'
        ? m.provider
        : groupBy === 'family'
          ? m.family
          : groupBy === 'pricingTier'
            ? m.pricingTier
            : m.qualityTier;
    if (!key) {
      uncataloged.push(m);
      continue;
    }
    const list = buckets.get(key) ?? [];
    list.push(m);
    buckets.set(key, list);
  }
  for (const [k, list] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    sections.push({ title: k, models: list });
  }
  if (uncataloged.length > 0) {
    sections.push({ title: 'Not described by the catalog', models: uncataloged });
  }
  return sections;
}

export function buildModelWorkspaceModal(input: {
  readonly models: readonly ModelCatalogEntry[];
  readonly query: string;
  readonly categoryFilter: ModelCategoryFilter;
  readonly availableOnly: boolean;
  readonly groupBy: ModelGroupBy;
  readonly selectedIndex: number;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
}): SurfaceLayer {
  const sections = groupModelCatalog(input.models, input);
  const flat: ModelCatalogEntry[] = [];
  const allRows: string[] = [];
  let selectedRowIdx = 0;
  for (const sec of sections) {
    for (const m of sec.models) flat.push(m);
  }
  const clampedSel = flat.length > 0 ? Math.max(0, Math.min(flat.length - 1, input.selectedIndex)) : 0;
  let runningIdx = 0;
  for (const sec of sections) {
    allRows.push(`\x1b[38;5;44m── ${sanitizeDisplayText(sec.title)} ──\x1b[0m`);
    for (const m of sec.models) {
      const idx = runningIdx++;
      if (idx === clampedSel) selectedRowIdx = allRows.length;
      const sel = idx === clampedSel ? '▸ ' : '  ';
      const ctxStr = m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k` : '?';
      const tierStr = m.pricingTier === 'free' ? '\x1b[38;5;78mfree\x1b[0m' : sanitizeDisplayText(m.pricingTier ?? 'unlisted');
      allRows.push(`${sel}${sanitizeDisplayText(m.id)} (${sanitizeDisplayText(m.provider)}) · ${ctxStr} · ${tierStr}`);
    }
  }
  const headerLines = [
    `> ${sanitizeModalInput(input.query) || 'Search models...'}   [filter:${input.categoryFilter}] [group:${input.groupBy}]${input.availableOnly ? ' [available]' : ''}`,
    '',
  ];
  const body: string[] = [...headerLines];
  if (flat.length === 0) {
    body.push('No models match the active filters.');
  } else {
    const maxBodyRows = computeModalBodyHeight(input.rows);
    const listBudget = Math.max(1, maxBodyRows - headerLines.length);
    const win = computeListWindow(allRows.length, selectedRowIdx, Math.max(1, listBudget - (allRows.length > listBudget ? 2 : 0)));
    if (win.start > 0) body.push(`\x1b[38;5;244m  ↑ ${win.start} rows above\x1b[0m`);
    body.push(...allRows.slice(win.start, win.end));
    if (win.end < allRows.length) body.push(`\x1b[38;5;244m  ↓ ${allRows.length - win.end} rows below\x1b[0m`);
  }
  return buildSurfaceModalLayer({
    title: 'Model Workspace',
    subtitle: `${flat.length} models`,
    cols: input.cols,
    rows: input.rows,
    bodyLines: body,
    footerHint: '↑/↓ select · g groupBy · f category · a available · Enter activate · Esc close',
    isLight: input.isLight,
  });
}

// ---------------------------------------------------------------------------
// 7. Onboarding Wizard Modal (`/setup`)
// ---------------------------------------------------------------------------

export const ONBOARDING_TOPICS = [
  'model', 'sign-in', 'chat-apps', 'cloudflare', 'safety',
  'memory', 'telemetry', 'automation', 'devices-voice', 'provider-behaviour', 'advanced',
] as const;

export type OnboardingTopic = (typeof ONBOARDING_TOPICS)[number];

export type OnboardingFieldKind =
  | 'checklist' | 'radio' | 'action' | 'text' | 'masked' | 'modelPicker' | 'acknowledgement' | 'status';

export interface OnboardingField {
  readonly id: string;
  readonly label: string;
  readonly kind: OnboardingFieldKind;
  readonly description: string;
  readonly value: string | boolean;
  readonly dirty?: boolean | undefined;
  readonly validationError?: string | undefined;
}

export function buildOnboardingWizardModal(input: {
  readonly topic: OnboardingTopic;
  readonly fields: readonly OnboardingField[];
  readonly selectedIndex: number;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
}): SurfaceLayer {
  const clamped = input.fields.length > 0 ? Math.max(0, Math.min(input.fields.length - 1, input.selectedIndex)) : 0;
  const body: string[] = [
    `Topic: ${sanitizeDisplayText(input.topic)} (${ONBOARDING_TOPICS.indexOf(input.topic) + 1}/${ONBOARDING_TOPICS.length})`,
    '',
  ];
  const focused = input.fields[clamped];
  const detailRows = focused ? (focused.validationError ? 3 : 2) : 0;
  const maxBodyRows = computeModalBodyHeight(input.rows);
  const rawListBudget = Math.max(1, maxBodyRows - body.length - detailRows);
  const listBudget = Math.max(1, rawListBudget - (input.fields.length > rawListBudget ? 2 : 0));
  const win = computeListWindow(input.fields.length, clamped, listBudget);
  if (win.start > 0) body.push(`\x1b[38;5;244m  ↑ ${win.start} above\x1b[0m`);
  for (let idx = win.start; idx < win.end; idx += 1) {
    const f = input.fields[idx]!;
    const sel = idx === win.clamped ? '▸' : ' ';
    const dirty = f.dirty ? '◇ ' : '  ';
    let displayVal: string;
    if (f.kind === 'checklist' || f.kind === 'acknowledgement') displayVal = f.value ? '✓' : '□';
    else if (f.kind === 'radio') displayVal = f.value ? '◉' : '○';
    else if (f.kind === 'action') displayVal = '▶';
    else if (f.kind === 'masked') displayVal = f.value ? '••••••••' : '(unset)';
    else displayVal = sanitizeModalInput(String(f.value || '(unset)'));
    body.push(`${sel} ${dirty}${sanitizeDisplayText(f.label)}: ${displayVal}`);
  }
  if (win.end < input.fields.length) {
    body.push(`\x1b[38;5;244m  ↓ ${input.fields.length - win.end} below\x1b[0m`);
  }
  if (focused) {
    body.push('', `Description: ${sanitizeDisplayText(focused.description)}`);
    if (focused.validationError) {
      body.push(`\x1b[38;5;203mError: ${sanitizeDisplayText(focused.validationError)}\x1b[0m`);
    }
  }
  return buildSurfaceModalLayer({
    title: 'GoodVibes Onboarding & Setup',
    subtitle: input.topic,
    cols: input.cols,
    rows: input.rows,
    bodyLines: body,
    footerHint: '↑/↓ field · ←/→ topic · Space/Enter edit · Ctrl+S save & verify · Esc close',
    isLight: input.isLight,
  });
}
