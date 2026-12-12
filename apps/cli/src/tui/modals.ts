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

/**
 * Construct a dimmed centered `SurfaceLayer` matching `main`'s modal chrome:
 * 86% width (max 124), 8% top, half-block `▄`/`▀` cap rows preserving dimmed bg, 4-col side padding.
 */
export function buildSurfaceModalLayer(opts: SurfaceModalBuildOptions): SurfaceLayer {
  const modalWidth = Math.max(44, Math.min(124, Math.floor(opts.cols * 0.86), opts.cols - 4));
  const topY = Math.max(1, Math.floor(opts.rows * 0.08));
  const maxBodyRows = Math.max(4, opts.rows - topY * 2 - 6);
  const innerWidth = Math.max(20, modalWidth - 8);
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
  const titleText = truncateDisplay(`✦ ${opts.title}${opts.subtitle ? `  ${opts.subtitle}` : ''}`, Math.max(10, innerWidth - escTag.length - 2));
  const titleGap = Math.max(1, innerWidth - getDisplayWidth(titleText) - escTag.length);
  lines.push(makePanelRow(`${accentSgr}${titleText}\x1b[0m${' '.repeat(titleGap)}${mutedSgr}${escTag}\x1b[0m`));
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

  // Opens scrolled to newest messages (`scrollBack = 0` shows tail)
  const visibleRows = Math.max(4, input.rows - 16);
  const scrollBack = Math.max(0, input.scrollBack ?? 0);
  const end = Math.max(0, input.messages.length - scrollBack);
  const start = Math.max(0, end - visibleRows);
  for (let i = start; i < end; i += 1) {
    const m = input.messages[i]!;
    const share = input.contextWindow > 0 ? (m.tokens / input.contextWindow) * 100 : 0;
    const heavy = share >= 10;
    const prefix = heavy ? '\x1b[38;5;203m● ' : '  ';
    body.push(`${prefix}#${i + 1} [${m.role}] ${m.label} — ${m.tokens.toLocaleString()} tok (${share.toFixed(1)}%)${heavy ? '\x1b[0m' : ''}`);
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
    const clamped = Math.max(0, Math.min(input.entries.length - 1, input.selectedIndex));
    input.entries.forEach((e, idx) => {
      const savingsPct = e.beforeTokens > 0 ? Math.round(((e.beforeTokens - e.afterTokens) / e.beforeTokens) * 100) : 0;
      const gradeStr = e.qualityGrade
        ? ` · grade ${e.qualityGrade}${e.qualityScore !== undefined ? ` (${Math.round(e.qualityScore * 100)}%)` : ''}`
        : '';
      const sel = idx === clamped ? '▸ ' : '  ';
      body.push(
        `${sel}[${e.trigger}] ${e.snapshotId.slice(0, 12)} · ${e.beforeMessages}→${e.afterMessages} msgs · -${savingsPct}% (${e.beforeTokens}→${e.afterTokens} tok)${gradeStr}`,
      );
    });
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
  const body: string[] = [
    `Scope: [${input.scope}] (press v to cycle session | working | staged | head) · ${input.files.length} file(s)`,
    '',
  ];
  const clamped = input.files.length > 0 ? Math.max(0, Math.min(input.files.length - 1, input.selectedIndex)) : 0;
  for (let i = 0; i < Math.min(input.files.length, 10); i += 1) {
    const f = input.files[i]!;
    const mark = i === clamped ? '▸' : ' ';
    const rev = f.reviewed ? '✓' : ' ';
    const stg = f.staged ? '[S]' : '   ';
    const chip = f.semanticDiff ? formatSemanticDiffChip(f.semanticDiff) : '';
    body.push(`${mark} ${rev} ${stg} ${f.path} (+${f.added}/-${f.removed})${chip ? `  · ${chip}` : ''}`);
  }
  const active = input.files[clamped];
  if (active?.hunks?.length) {
    body.push('', ...active.hunks.slice(0, 8));
  }
  if (input.commentDraft !== undefined) {
    body.push('', `Review comment draft: ${input.commentDraft}`);
  }
  if (input.commitDraft !== undefined) {
    body.push('', `Commit draft: ${input.commitDraft}`);
  }
  if (input.recentCommits && input.recentCommits.length > 0) {
    body.push('', 'Recent commits:', ...input.recentCommits.slice(0, 3).map((c) => `  ${c}`));
  }
  return buildSurfaceModalLayer({
    title: input.mode === 'preview' ? 'Diff Preview' : 'Changes & Diff Review',
    subtitle: input.scope,
    cols: input.cols,
    rows: input.rows,
    bodyLines: body,
    footerHint: input.mode === 'preview'
      ? '↑/↓ inspect · Enter confirm · Esc close'
      : 'v scope · s stage/unstage · r revert hunk · c comment · e $EDITOR · Esc close',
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
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const body: string[] = [
    `> ${input.query || 'Type to filter bookmarks by key or label...'}`,
    '',
  ];
  if (filtered.length === 0) {
    body.push('No bookmarks match.');
  } else {
    filtered.forEach((b, idx) => {
      const sel = idx === clamped ? '▸ ' : '  ';
      body.push(`${sel}${b.label} [${b.key}]${b.savedPath ? ' (saved)' : ''}`);
    });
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
  } | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
}): SurfaceLayer {
  const body: string[] = [];
  if (input.mode === 'form' && input.form) {
    body.push(
      `Name:      ${input.form.name || '(required)'}`,
      `Scope:     ${input.form.scope}`,
      `Transport: ${input.form.transport}`,
      `Command/URL: ${input.form.target || '(required)'}`,
      '',
      'Press Enter to save & reload MCP runtime live.',
    );
  } else {
    const q = input.query.trim().toLowerCase();
    const filtered = q
      ? input.servers.filter((s) => s.id.toLowerCase().includes(q) || s.target.toLowerCase().includes(q))
      : input.servers;
    const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
    body.push(`> ${input.query || 'Filter MCP servers...'}`, '');
    if (filtered.length === 0) {
      body.push('No MCP servers configured. Press a to add one.');
    } else {
      filtered.forEach((s, idx) => {
        const dot = s.status === 'connected' ? '●' : s.status === 'error' ? '✕' : '○';
        body.push(`${idx === clamped ? '▸' : ' '} ${dot} ${s.id} (${s.transport}/${s.scope}) · ${s.toolCount} tools · ${s.target}`);
      });
    }
    if (input.confirmRemoveId) {
      body.push('', `\x1b[38;5;203mRemove MCP server "${input.confirmRemoveId}"? Press y to confirm, n to cancel.\x1b[0m`);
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
  const body: string[] = [
    `> ${input.query || 'Search models...'}   [filter:${input.categoryFilter}] [group:${input.groupBy}]${input.availableOnly ? ' [available]' : ''}`,
    '',
  ];
  for (const sec of sections) {
    body.push(`\x1b[38;5;44m── ${sec.title} ──\x1b[0m`);
    for (const m of sec.models) {
      const idx = flat.length;
      flat.push(m);
      const sel = idx === input.selectedIndex ? '▸ ' : '  ';
      const ctxStr = m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k` : '?';
      const tierStr = m.pricingTier === 'free' ? '\x1b[38;5;78mfree\x1b[0m' : (m.pricingTier ?? 'unlisted');
      body.push(`${sel}${m.id} (${m.provider}) · ${ctxStr} · ${tierStr}`);
    }
  }
  if (flat.length === 0) body.push('No models match the active filters.');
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
    `Topic: ${input.topic} (${ONBOARDING_TOPICS.indexOf(input.topic) + 1}/${ONBOARDING_TOPICS.length})`,
    '',
  ];
  input.fields.forEach((f, idx) => {
    const sel = idx === clamped ? '▸' : ' ';
    const dirty = f.dirty ? '◇ ' : '  ';
    let displayVal: string;
    if (f.kind === 'checklist' || f.kind === 'acknowledgement') displayVal = f.value ? '✓' : '□';
    else if (f.kind === 'radio') displayVal = f.value ? '◉' : '○';
    else if (f.kind === 'action') displayVal = '▶';
    else if (f.kind === 'masked') displayVal = f.value ? '••••••••' : '(unset)';
    else displayVal = String(f.value || '(unset)');
    body.push(`${sel} ${dirty}${f.label}: ${displayVal}`);
  });
  const focused = input.fields[clamped];
  if (focused) {
    body.push('', `Description: ${focused.description}`);
    if (focused.validationError) {
      body.push(`\x1b[38;5;203mError: ${focused.validationError}\x1b[0m`);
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
