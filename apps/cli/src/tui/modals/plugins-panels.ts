import { whyNotDone } from '@goodvibes/client-runtime';
import {
  asksForTrust,
  codeFence,
  codeOf,
  endsCode,
  firstChars,
  hasMoreRows,
  NEWER_ONE_DOWN,
  NOTHING_SHOWN,
  pluginLoadAction,
  pluginLogName,
  PLUGINS_INTRODUCTION,
  pluginStateLabel,
  runsOnce,
  trustMeans,
  type CodeFence,
  type PluginScreen,
} from '@goodvibes/contracts';
import type { PluginTrustTier } from '@goodvibes/tools-core';
import type { RenderedPluginPanelData } from '../../plugin-command.ts';
import { plainLines, sanitizeDisplayText, stripAllAnsi } from '../ansi-sanitize.ts';
import type { SurfaceLayer } from '../cell-grid.ts';
import {
  beginModal,
  clipText,
  drawList,
  drawNarrowList,
  finishModal,
  fitModalPresetHeight,
  inset,
  insetLines,
  MODAL_MARK_INSET,
  resolveKitTokens,
  scrollCountText,
  searchRow,
  typedText,
  wrapLines,
  type InsetLine,
  type KitHint,
  type KitRow,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { getDisplayWidth, wrapAnsiLine } from '../width.ts';
import { isFailure, noticeLine, putNarrowNotice } from './notice.ts';
import { drawLogEnd, textsOf, type PluginLogView } from './plugin-log.ts';

// ---------------------------------------------------------------------------
// 1. Plugins Manager Modal (`/plugins`)
// ---------------------------------------------------------------------------

export interface PluginModalEntry {
  readonly id: string;
  /** What kind of bundle it comes from; none for a plugin. */
  readonly kind?: string | undefined;
  readonly name?: string | undefined;
  readonly version?: string | undefined;
  readonly state: string;
  readonly trustTier: 'untrusted' | 'limited' | 'trusted' | string;
  readonly reason?: string | undefined;
  readonly olderRuns?: boolean | undefined;
  readonly toolCount?: number | undefined;
  readonly commandCount?: number | undefined;
  readonly panelCount?: number | undefined;
  readonly hookCount?: number | undefined;
  readonly providerCount?: number | undefined;
  readonly channelCount?: number | undefined;
}

/** One as the service tells of it. */
export interface PluginStatusRow extends Pick<PluginModalEntry, 'id' | 'kind' | 'name' | 'version' | 'state' | 'trustTier' | 'reason' | 'olderRuns'> {
  readonly tools?: readonly string[] | undefined;
  readonly commands?: readonly string[] | undefined;
  readonly panels?: readonly string[] | undefined;
  readonly hooks?: readonly string[] | undefined;
  readonly providers?: readonly string[] | undefined;
  readonly channels?: readonly string[] | undefined;
}

export interface PluginBundleSummaryEntry {
  readonly id: string;
  readonly version: string;
  readonly kind: string;
  readonly trustTier: string;
  readonly quarantined?: boolean | undefined;
  /** Why it doesn't run. */
  readonly reason?: string | undefined;
  readonly description?: string | undefined;
  /** What it asks for. */
  readonly capabilities?: readonly string[] | undefined;
}

export type PluginManagerListItem =
  | { readonly entryKind: 'plugin'; readonly plugin: PluginModalEntry }
  | { readonly entryKind: 'bundle'; readonly bundle: PluginBundleSummaryEntry };

export const TRUST_TIERS: readonly PluginTrustTier[] = ['untrusted', 'limited', 'trusted'];

/** What one asks for, by what is noted at its installation. */
const askedBy = (
  { pluginId, pluginKind = 'plugin' }: { readonly pluginId: string; readonly pluginKind?: string | undefined },
  bundles: readonly PluginBundleSummaryEntry[],
): readonly string[] | undefined => bundles.find(({ id, kind }) => id === pluginId && kind === pluginKind)?.capabilities;

export interface PluginTrustChoice {
  readonly kind: 'trust';
  readonly pluginId: string;
  /** The kind of its bundle: a plugin and a skill may have the same id. */
  readonly pluginKind?: string | undefined;
  readonly currentTier: PluginTrustTier;
  readonly selectedTier: PluginTrustTier;
}

export type PluginConfirmAction =
  | { readonly kind: 'unload'; readonly pluginId: string; readonly pluginKind?: string | undefined }
  | PluginTrustChoice;

function trustChoiceRows({ pluginId, currentTier, selectedTier }: PluginTrustChoice, asked: readonly string[] | undefined, isNarrow: boolean, tokens: TuiThemeTokens): KitRow[] {
  return [
    { header: `Trust of "${sanitizeDisplayText(pluginId)}"`, headerAsWritten: true },
    ...TRUST_TIERS.map((tier): KitRow => ({
      label: tier,
      // Beside the list there is no room for it on the row; it stands below the rows there.
      desc: isNarrow ? trustMeans(tier, asked) : undefined,
      selected: tier === selectedTier,
      hitId: `trust:${tier}`,
      ...(tier === currentTier ? { mark: '●', markFg: trustTierColor(tier, tokens) } : {}),
    })),
  ];
}

export function filterPluginManagerItems(
  plugins: readonly PluginModalEntry[],
  bundles: readonly PluginBundleSummaryEntry[],
  query: string,
): PluginManagerListItem[] {
  const q = sanitizeDisplayText(query).trim().toLowerCase();
  const matches = (parts: readonly (string | undefined)[]): boolean => {
    if (!q) return true;
    return parts.some((p) => (p ? sanitizeDisplayText(p).toLowerCase().includes(q) : false));
  };
  const out: PluginManagerListItem[] = [];
  for (const plugin of plugins) {
    if (matches([plugin.id, plugin.name, pluginStateLabel(plugin.state), plugin.trustTier, plugin.reason, plugin.version])) {
      out.push({ entryKind: 'plugin', plugin });
    }
  }
  for (const bundle of bundles) {
    if (matches([bundle.id, bundle.kind, bundle.trustTier, bundle.version, bundle.description])) {
      out.push({ entryKind: 'bundle', bundle });
    }
  }
  return out;
}

/** Its state, and of an older version that runs, that the newer one doesn't. */
const stateOf = ({ state, olderRuns }: PluginModalEntry): string =>
  sanitizeDisplayText(`${pluginStateLabel(state)}${olderRuns ? ` · ${NEWER_ONE_DOWN}` : ''}`);

function pluginStatusGlyph({ state, olderRuns }: PluginModalEntry, tokens: TuiThemeTokens): { readonly mark: string; readonly fg: string } {
  const lower = state.toLowerCase();
  if (lower === 'active' || lower === 'loaded') return { mark: '●', fg: olderRuns ? tokens.warning : tokens.success };
  if (lower === 'quarantined') return { mark: '▲', fg: tokens.warning };
  if (lower === 'error' || lower === 'failed') return { mark: '✕', fg: tokens.error };
  return { mark: '○', fg: tokens.textFaint };
}

function trustTierColor(tier: string, tokens: TuiThemeTokens): string {
  const lower = tier.toLowerCase();
  if (lower === 'trusted') return tokens.success;
  if (lower === 'limited') return tokens.brand;
  return tokens.warning;
}

/** So much of what a plugin shows stands beside the list. */
const MAX_SHOWN_TEXT_CHARS = 160;

export function buildPluginsManagerModal(input: {
  readonly plugins: readonly PluginModalEntry[];
  readonly bundles: readonly PluginBundleSummaryEntry[];
  readonly query: string;
  readonly selectedIndex: number;
  readonly confirmAction?: PluginConfirmAction | undefined;
  readonly statusNotice?: string | undefined;
  /** Of the selected row. */
  readonly log?: PluginLogView | undefined;
  /** What the plugins show under the chat. */
  readonly screen?: PluginScreen | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const filtered = filterPluginManagerItems(input.plugins, input.bundles, input.query);
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];

  const activeCount = input.plugins.filter((p) => {
    const st = p.state.toLowerCase();
    return st === 'active' || st === 'loaded';
  }).length;

  const loadAction = focused?.entryKind === 'plugin' ? pluginLoadAction(focused.plugin.state) : undefined;
  const trustChoice = input.confirmAction?.kind === 'trust' ? input.confirmAction : undefined;
  const hints: KitHint[] = input.confirmAction
    ? trustChoice
      ? [['↑↓', 'choose'], ['⏎', 'set'], ['esc', 'cancel']]
      : [['y/⏎', 'stop'], ['n/esc', 'keep']]
    : [
        ['↑↓', 'move'],
        ['⏎', 'log'],
        ['ctrl+t', 'trust'],
        ...(loadAction ? [['ctrl+d', loadAction] satisfies KitHint] : []),
        ['ctrl+r', 'load all again'],
        ['ctrl+p', 'pages'],
        ['esc', 'close'],
      ];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Plugins',
    sub: `${activeCount} of ${input.plugins.length} running · ${input.bundles.length} bundle${input.bundles.length === 1 ? '' : 's'}`,
    hints,
    height: fitModalPresetHeight(input.rows, 'workspace'),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const safeQuery = sanitizeDisplayText(input.query);
  searchRow(frame, frame.top, safeQuery, 'Search the plugins', `${filtered.length} found`);

  const bodyTop = frame.top + 2;
  const rows: KitRow[] = [];
  if (filtered.length === 0) {
    rows.push({
      label: input.plugins.length > 0 || input.bundles.length > 0
        ? 'No plugin like that.'
        : isFailure(input.statusNotice) ? 'No plugins to show.' : 'There are no plugins yet. `goodvibes plugin init` makes one.',
      muted: true,
    });
  } else {
    let addedPluginsHeader = false;
    let addedBundlesHeader = false;
    filtered.forEach((item, idx) => {
      if (item.entryKind === 'plugin') {
        if (!addedPluginsHeader) {
          rows.push({ header: 'plugins' });
          addedPluginsHeader = true;
        }
        const p = item.plugin;
        const safeId = sanitizeDisplayText(p.id);
        const safeVer = p.version ? `@${sanitizeDisplayText(p.version)}` : '';
        const safeTier = sanitizeDisplayText(p.trustTier);
        const glyph = pluginStatusGlyph(p, tokens);
        rows.push({
          mark: glyph.mark,
          markFg: glyph.fg,
          label: `${safeId}${safeVer}`,
          desc: stateOf(p),
          right: safeTier,
          rightFg: trustTierColor(safeTier, tokens),
          selected: idx === clamped,
          hitId: `plugin:${idx}`,
        });
      } else {
        if (!addedBundlesHeader) {
          rows.push({ header: 'installed bundles' });
          addedBundlesHeader = true;
        }
        const b = item.bundle;
        const safeId = sanitizeDisplayText(b.id);
        const safeVer = sanitizeDisplayText(b.version);
        const safeKind = sanitizeDisplayText(b.kind);
        const safeTier = sanitizeDisplayText(b.trustTier);
        rows.push({
          mark: b.quarantined ? '▲' : '◆',
          markFg: b.quarantined ? tokens.warning : tokens.info,
          label: `${safeId}@${safeVer}`,
          desc: b.quarantined ? `${safeKind} · does not run` : safeKind,
          right: safeTier,
          rightFg: trustTierColor(safeTier, tokens),
          selected: idx === clamped,
          hitId: `plugin:${idx}`,
        });
      }
    });
  }

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.56);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);

    const detailX = listX1 + 3;
    const detailW = Math.max(10, frame.r - detailX + 1);
    const detailH = Math.max(4, frame.bottom - bodyTop + 1);
    const p = inset(frame.canvas, detailX, bodyTop, detailW, detailH);
    const lines: InsetLine[] = [];
    let linesTop = p.top;

    if (trustChoice) {
      const asked = askedBy(trustChoice, input.bundles);
      const rows = trustChoiceRows(trustChoice, asked, false, tokens);
      linesTop += drawList(frame.canvas, { rows, top: p.top, bottom: p.bottom, x0: p.l + MODAL_MARK_INSET, x1: p.r - MODAL_MARK_INSET }).rendered;
      lines.push({ text: trustMeans(trustChoice.selectedTier, asked), style: { fg: tokens.textMuted } });
      lines.push({ text: '' });
    } else if (input.confirmAction) {
      const targetId = sanitizeDisplayText(input.confirmAction.pluginId);
      lines.push({ text: `Stop the plugin "${targetId}"? (y/⏎ stop · n/esc keep)`, style: { fg: tokens.warning, bold: true } });
      lines.push({ text: '' });
    } else if (input.statusNotice) {
      lines.push(noticeLine(input.statusNotice, tokens), { text: '' });
    }

    if (focused?.entryKind === 'plugin') {
      const pl = focused.plugin;
      const safeName = sanitizeDisplayText(pl.name || pl.id);
      const safeId = sanitizeDisplayText(pl.id);
      const safeTier = sanitizeDisplayText(pl.trustTier);
      lines.push({ text: safeName, style: { fg: tokens.text, bold: true } });
      lines.push({
        text: `${safeId}${pl.version ? `@${sanitizeDisplayText(pl.version)}` : ''} · ${safeTier}`,
        style: { fg: trustTierColor(safeTier, tokens) },
      });
      lines.push({ text: `State: ${stateOf(pl)}`, style: { fg: pluginStatusGlyph(pl, tokens).fg } });
      if (pl.reason) {
        lines.push({ text: sanitizeDisplayText(pl.reason), style: { fg: tokens.warning } });
      }
      lines.push({ text: '' });
      const counts = [
        pl.toolCount ? `tools (${pl.toolCount})` : '',
        pl.commandCount ? `commands (${pl.commandCount})` : '',
        pl.panelCount ? `pages (${pl.panelCount})` : '',
        pl.hookCount ? `hooks (${pl.hookCount})` : '',
        pl.providerCount ? `providers (${pl.providerCount})` : '',
        pl.channelCount ? `channels (${pl.channelCount})` : '',
      ].filter(Boolean);
      if (counts.length > 0) {
        lines.push({ text: `It adds: ${counts.join(', ')}`, style: { fg: tokens.textMuted } });
      }
      const asked = asksForTrust(askedBy({ pluginId: pl.id, pluginKind: pl.kind }, input.bundles) ?? []);
      // A limited one doesn't run for it, and its state says so.
      if (asked && pl.trustTier !== 'limited') lines.push({ text: `It asks to ${asked}.`, style: { fg: tokens.textMuted } });
      const shown = textsOf(input.screen ?? NOTHING_SHOWN, pluginLogName(pl.id, pl.kind)).map(({ key, text }) => `${key}: ${firstChars(text, MAX_SHOWN_TEXT_CHARS)}`).join(' · ');
      if (shown) {
        const isWhole = shown.length < MAX_SHOWN_TEXT_CHARS;
        lines.push({
          text: `It shows: ${sanitizeDisplayText(firstChars(shown, MAX_SHOWN_TEXT_CHARS))}${isWhole ? '' : '… All of it stands above the log.'}`,
          style: { fg: tokens.textMuted },
        });
      }
      lines.push({ text: '' });
      const loadKey = loadAction ? ` · Ctrl+D: ${loadAction}` : '';
      lines.push({ text: `Enter: log · Ctrl+T: trust${loadKey} · Ctrl+R: load all again · Ctrl+P: pages of plugins`, style: { fg: tokens.textFaint } });
    } else if (focused?.entryKind === 'bundle') {
      const b = focused.bundle;
      const safeId = sanitizeDisplayText(b.id);
      const safeKind = sanitizeDisplayText(b.kind);
      const safeTier = sanitizeDisplayText(b.trustTier);
      lines.push({ text: `${safeId}@${sanitizeDisplayText(b.version)}`, style: { fg: tokens.text, bold: true } });
      lines.push({ text: `${safeKind} · ${safeTier}`, style: { fg: trustTierColor(safeTier, tokens) } });
      if (b.quarantined) {
        lines.push({ text: sanitizeDisplayText(b.reason ?? runsOnce(b.capabilities ?? [])), style: { fg: tokens.warning } });
      }
      if (b.description) {
        lines.push({ text: '' });
        lines.push({ text: sanitizeDisplayText(b.description), style: { fg: tokens.textMuted } });
      }
      const asked = asksForTrust(b.capabilities ?? []);
      if (asked && b.trustTier !== 'limited') lines.push({ text: `It asks to ${asked}.`, style: { fg: tokens.textMuted } });
      lines.push({ text: '' });
      lines.push({ text: 'Enter: log · Ctrl+T: trust · Ctrl+R: load all again', style: { fg: tokens.textFaint } });
    } else {
      lines.push({ text: PLUGINS_INTRODUCTION, style: { fg: tokens.textMuted } });
    }
    const next = insetLines(frame.canvas, p, p.l, linesTop, lines);
    if (input.log) drawLogEnd(frame.canvas, p, next + 1, input.log);
  } else {
    let curTop = bodyTop;
    const banner = input.confirmAction
      ? {
          text: `Stop "${sanitizeDisplayText(input.confirmAction.pluginId)}"? y/n`,
          style: { fg: tokens.warning, bold: true },
        }
      : input.statusNotice
        ? noticeLine(input.statusNotice, tokens)
        : undefined;
    if (trustChoice) {
      curTop += drawList(frame.canvas, { rows: trustChoiceRows(trustChoice, askedBy(trustChoice, input.bundles), true, tokens), top: curTop, bottom: frame.bottom, x0: frame.l, x1: frame.r }).rendered + 1;
    } else if (banner) {
      curTop = putNarrowNotice(frame, curTop, banner);
    }
    const reason = trustChoice ? undefined : focused?.entryKind === 'plugin' ? focused.plugin.reason : focused?.bundle.reason;
    drawNarrowList(frame, rows, curTop, { text: sanitizeDisplayText(reason ?? ''), style: { fg: tokens.warning } });
  }

  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 2. Declarative Plugin Panels Modal (`/panels`)
// ---------------------------------------------------------------------------

export interface PluginPanelModalEntry {
  readonly pluginId: string;
  readonly id: string;
  readonly title: string;
  readonly hasActions?: boolean | undefined;
}

export interface PanelInteractiveTarget {
  readonly kind: 'action' | 'tab' | 'form-field' | 'form-submit';
  readonly id: string;
  readonly label: string;
  readonly fieldIndex?: number | undefined;
}

export function getPanelKey(entry: PluginPanelModalEntry): string {
  return entry.pluginId ? `${entry.pluginId}:${entry.id}` : entry.id;
}

/** Collect all focusable interactive targets (tabs, form fields + submit, actions) in deterministic order. */
export function extractPanelInteractiveTargets(rendered: RenderedPluginPanelData | null): PanelInteractiveTarget[] {
  const out: PanelInteractiveTarget[] = [];
  const s = rendered?.structured;
  if (!s) return out;
  if (Array.isArray(s.tabs)) {
    for (const tab of s.tabs) {
      out.push({ kind: 'tab', id: tab.id, label: sanitizeDisplayText(tab.label) });
    }
  }
  if (s.form && Array.isArray(s.form.fields) && s.form.fields.length > 0) {
    s.form.fields.forEach((field, idx) => {
      out.push({
        kind: 'form-field',
        id: field.name,
        label: sanitizeDisplayText(field.label),
        fieldIndex: idx,
      });
    });
    out.push({
      kind: 'form-submit',
      id: s.form.actionId,
      label: sanitizeDisplayText(s.form.submitLabel || 'Submit'),
    });
  }
  if (Array.isArray(s.actions)) {
    for (const act of s.actions) {
      out.push({ kind: 'action', id: act.id, label: sanitizeDisplayText(act.label) });
    }
  }
  return out;
}

/** The name of the field that what is typed goes into. */
export function selectedTextField(rendered: RenderedPluginPanelData | null, selectedActionIndex: number): string | undefined {
  const targets = extractPanelInteractiveTargets(rendered);
  const target = targets[Math.max(0, Math.min(targets.length - 1, selectedActionIndex))];
  if (target?.kind !== 'form-field' || target.fieldIndex === undefined) return undefined;
  const field = rendered?.structured?.form?.fields[target.fieldIndex];
  return field && field.kind !== 'toggle' && field.kind !== 'select' ? target.id : undefined;
}

/** A text with the lines and columns it has. */
const wrapAsWritten = (raw: string, maxW: number): string[] => plainLines(raw).flatMap((line) => {
  const segs = wrapAnsiLine(line, Math.max(4, maxW));
  return segs.length > 0 ? segs : [''];
});

/** The rows of a short text, all but the first a little further in. */
const wrapHanging = (raw: string, maxW: number): string[] =>
  wrapLines(sanitizeDisplayText(raw), Math.max(4, maxW - 2)).map((line, at) => (at === 0 ? line : `  ${line}`));

/** Where a drawing of a panel ended. */
export interface PanelReach {
  /** How many lines are on the screen at once. */
  readonly room: number;
  /** How far it can be scrolled. */
  readonly maxScroll: number;
  /** How many lines lie between what is shown and the rows of its table that aren't loaded yet. */
  readonly linesToMoreRows: number;
}

type PanelLine = InsetLine & { readonly isRowsEnd?: true };

/** The part of the lines that is on the screen, and what lies around it. */
function shownPart(lines: readonly PanelLine[], room: number, scrollOffset: number) {
  const maxScroll = Math.max(0, lines.length - room);
  const above = Math.max(0, Math.min(maxScroll, Math.floor(scrollOffset)));
  const rowsEnd = lines.findIndex((line) => line.isRowsEnd);
  return {
    shown: lines.slice(above, above + room),
    countText: scrollCountText(above, Math.max(0, lines.length - above - room)),
    reach: { room, maxScroll, linesToMoreRows: rowsEnd < 0 ? Infinity : rowsEnd - above - room } satisfies PanelReach,
  };
}

/** How wide the columns of a table would have to be, by its first row. Only rows that have come since are measured. */
const measuredTables = new WeakMap<readonly string[], { rowCount: number; readonly needs: number[] }>();

function columnNeeds(columns: readonly string[], rows: ReadonlyArray<readonly string[]>): readonly number[] {
  const first = rows[0];
  const table = (first && measuredTables.get(first)) ?? { rowCount: 0, needs: columns.map((c) => Math.max(3, getDisplayWidth(c))) };
  for (const row of rows.slice(table.rowCount)) {
    columns.forEach((_, i) => {
      table.needs[i] = Math.max(table.needs[i] ?? 0, getDisplayWidth(sanitizeDisplayText(row[i] ?? '')));
    });
  }
  table.rowCount = Math.max(table.rowCount, rows.length);
  if (first) measuredTables.set(first, table);
  return table.needs;
}

/** The narrow columns get what they need, the wide ones share the rest. */
function fittingWidths(needs: readonly number[], room: number): readonly number[] {
  const widths = [...needs];
  const byNeed = needs.map((_, i) => i).sort((a, b) => (needs[a] ?? 0) - (needs[b] ?? 0));
  let left = room;
  byNeed.forEach((column, i) => {
    const width = Math.min(needs[column] ?? 0, Math.max(4, Math.floor(left / (byNeed.length - i))));
    widths[column] = width;
    left -= width;
  });
  return widths;
}

/** Where the cursor stands in the text that is being typed. */
type CursorOf = (text: string) => number;

function buildRenderedPanelContentLines(input: {
  readonly rendered: RenderedPluginPanelData | null;
  readonly loading?: boolean | undefined;
  readonly error?: string | undefined;
  readonly maxWidth: number;
  readonly selectedActionIndex: number;
  readonly activeTabId?: string | undefined;
  readonly formEditing: boolean;
  readonly formValues: Readonly<Record<string, string | boolean>>;
  readonly cursorOf?: CursorOf | undefined;
  readonly tokens: TuiThemeTokens;
}): PanelLine[] {
  const { rendered, loading, error, maxWidth, selectedActionIndex, activeTabId, formEditing, formValues, tokens } = input;
  const { cursorOf = (text) => text.length } = input;
  const w = Math.max(6, maxWidth);
  const lines: PanelLine[] = [];

  if (loading && !rendered) {
    lines.push({ text: 'Loading…', style: { fg: tokens.textMuted } });
    return lines;
  }
  if (error) {
    for (const seg of wrapAsWritten(whyNotDone('The page could not be loaded', error), w)) {
      lines.push({ text: seg, style: { fg: tokens.error, bold: true } });
    }
    return lines;
  }
  if (!rendered) {
    lines.push({ text: 'Choose a page on the left.', style: { fg: tokens.textMuted } });
    return lines;
  }

  const s = rendered.structured;
  for (const line of wrapLines(sanitizeDisplayText(s?.title || rendered.title || rendered.id || 'Page of a Plugin'), w)) {
    lines.push({ text: line, style: { fg: tokens.text, bold: true } });
  }
  if (rendered.worksIn) {
    for (const line of wrapLines(sanitizeDisplayText(`Works in ${rendered.worksIn}`), w)) lines.push({ text: line, style: { fg: tokens.textMuted } });
  }

  const targets = extractPanelInteractiveTargets(rendered);
  const clampedTargetIdx = targets.length > 0 ? Math.max(0, Math.min(targets.length - 1, selectedActionIndex)) : -1;
  const focusedTarget = clampedTargetIdx >= 0 ? targets[clampedTargetIdx] : undefined;

  let renderedAnyWidget = false;

  // 1. Tabs widget
  if (s && Array.isArray(s.tabs) && s.tabs.length > 0) {
    renderedAnyWidget = true;
    const activeId = activeTabId ?? s.tabs.find((t) => t.active)?.id ?? s.tabs[0]?.id;
    const tabTokens = s.tabs.map((tab) => {
      const label = sanitizeDisplayText(tab.label);
      const isFocused = focusedTarget?.kind === 'tab' && focusedTarget.id === tab.id;
      const isActive = tab.id === activeId;
      if (isFocused) return `▸[${label}]`;
      return isActive ? `[${label}]` : ` ${label} `;
    });
    for (const seg of wrapAnsiLine(tabTokens.join(' '), w)) {
      lines.push({ text: seg, style: { fg: tokens.brand, bold: true } });
    }
    lines.push({ text: '' });
  }

  // 2. Summary text
  if (s && typeof s.text === 'string' && s.text.length > 0) {
    renderedAnyWidget = true;
    for (const seg of wrapAsWritten(s.text, w)) {
      lines.push({ text: seg, style: { fg: tokens.text } });
    }
    lines.push({ text: '' });
  }

  // 3. Metrics widget
  if (s && Array.isArray(s.metrics) && s.metrics.length > 0) {
    renderedAnyWidget = true;
    lines.push({ text: '✦ figures', style: { fg: tokens.primary, bold: true } });
    for (const m of s.metrics) {
      const toneColor = m.tone === 'good'
        ? tokens.success
        : m.tone === 'warn'
          ? tokens.warning
          : m.tone === 'bad'
            ? tokens.error
            : tokens.text;
      for (const line of wrapHanging(`${m.label}: ${m.value}`, w - 2)) {
        lines.push({ text: `  ${line}`, style: { fg: toneColor, bold: m.tone !== undefined && m.tone !== 'default' } });
      }
    }
    lines.push({ text: '' });
  }

  // 4. Progress widget
  if (s && Array.isArray(s.progress) && s.progress.length > 0) {
    renderedAnyWidget = true;
    lines.push({ text: '✦ progress', style: { fg: tokens.primary, bold: true } });
    const barWidth = Math.max(6, Math.min(18, Math.floor(w * 0.3)));
    for (const pr of s.progress) {
      const safeMax = Number.isFinite(pr.max) && pr.max > 0 ? pr.max : 100;
      const safeVal = Number.isFinite(pr.value) ? Math.max(0, Math.min(safeMax, pr.value)) : 0;
      const ratio = safeVal / safeMax;
      const filled = Math.round(ratio * barWidth);
      const bar = `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, barWidth - filled))}`;
      const pct = Math.round(ratio * 100);
      const label = sanitizeDisplayText(pr.label);
      const how = `${bar}  ${pct}% (${safeVal}/${safeMax})`;
      // A long label gets rows of its own, so that the bar and the numbers can be seen.
      const rows = getDisplayWidth(label) + getDisplayWidth(how) + 4 <= w ? [`${label}  ${how}`] : [...wrapHanging(label, w - 2), how];
      for (const row of rows) lines.push({ text: clipText(`  ${row}`, w), style: { fg: tokens.info } });
    }
    lines.push({ text: '' });
  }

  // 5. Table widget
  if (s && s.table && Array.isArray(s.table.columns) && s.table.columns.length > 0) {
    renderedAnyWidget = true;
    const cols = s.table.columns.map((c) => sanitizeDisplayText(c));
    const colWidths = fittingWidths(columnNeeds(cols, s.table.rows), w - 2 - (cols.length - 1) * 3);
    const padCell = (text: string, width: number): string => {
      const clipped = clipText(text, width);
      const dw = getDisplayWidth(clipped);
      return dw < width ? `${clipped}${' '.repeat(width - dw)}` : clipped;
    };
    const headerRow = cols.map((c, i) => padCell(c, colWidths[i] ?? 4)).join(' │ ');
    const ruleRow = colWidths.map((cw) => '─'.repeat(cw)).join('─┼─');
    lines.push({ text: clipText(`  ${headerRow}`, w), style: { fg: tokens.brand, bold: true } });
    lines.push({ text: clipText(`  ${ruleRow}`, w), style: { fg: tokens.textFaint } });
    for (const row of s.table.rows) {
      lines.push({
        // Of a long table only the rows on the screen are ever written out
        get text() {
          const formatted = colWidths.map((cw, i) => padCell(sanitizeDisplayText(row[i] ?? ''), cw)).join(' │ ');
          return clipText(`  ${formatted}`, w);
        },
        style: { fg: tokens.text },
      });
    }
    if (hasMoreRows(s.table)) {
      const { rows, rowCount = 0 } = s.table;
      lines.push({
        text: clipText(`  ${rows.length.toLocaleString()} of ${rowCount.toLocaleString()} rows`, w),
        style: { fg: tokens.textFaint },
        isRowsEnd: true,
      });
    }
    lines.push({ text: '' });
  }

  // 6. Markdown widget
  if (s && typeof s.markdown === 'string' && s.markdown.trim().length > 0) {
    renderedAnyWidget = true;
    let fence: CodeFence | undefined;
    for (const rawLine of s.markdown.replace(/\r\n?/g, '\n').split('\n')) {
      const spacedLine = stripAllAnsi(rawLine).replaceAll('\t', '    ');
      const end = fence && endsCode(spacedLine, fence);
      if (end) fence = undefined;
      if (end === 'with') continue;
      if (fence) {
        lines.push({ text: clipText(`  │ ${codeOf(spacedLine, fence)}`, w), style: { fg: tokens.info } });
        continue;
      }
      const cleanLine = sanitizeDisplayText(rawLine);
      fence = codeFence(spacedLine);
      if (fence) {
        if (fence.lead) lines.push({ text: clipText(fence.lead, w), style: { fg: tokens.text } });
      } else if (/^#{1,3}\s+/.test(cleanLine)) {
        const heading = cleanLine.replace(/^#{1,3}\s+/, '');
        for (const seg of wrapAnsiLine(heading, w)) {
          lines.push({ text: seg, style: { fg: tokens.brand, bold: true } });
        }
      } else if (/^\s*[-*]\s+/.test(cleanLine)) {
        const bullet = `  • ${cleanLine.replace(/^\s*[-*]\s+/, '')}`;
        for (const seg of wrapAnsiLine(bullet, w)) {
          lines.push({ text: seg, style: { fg: tokens.textMuted } });
        }
      } else {
        for (const seg of wrapAnsiLine(cleanLine, w)) {
          lines.push({ text: seg, style: { fg: tokens.text } });
        }
      }
    }
    lines.push({ text: '' });
  }

  // 7. Sections widget
  if (s && Array.isArray(s.sections) && s.sections.length > 0) {
    renderedAnyWidget = true;
    for (const sec of s.sections) {
      if (sec.heading && sec.heading.trim()) {
        for (const line of wrapHanging(`✦ ${sec.heading}`, w)) lines.push({ text: line, style: { fg: tokens.primary, bold: true } });
      }
      for (const seg of wrapAsWritten(sec.body, w - 2)) lines.push({ text: `  ${seg}`, style: { fg: tokens.textMuted } });
      lines.push({ text: '' });
    }
  }

  // 8. Form widget
  if (s && s.form && Array.isArray(s.form.fields) && s.form.fields.length > 0) {
    renderedAnyWidget = true;
    lines.push({ text: '✦ form', style: { fg: tokens.primary, bold: true } });
    s.form.fields.forEach((field) => {
      const isFocused = focusedTarget?.kind === 'form-field' && focusedTarget.id === field.name;
      const prefix = isFocused ? '▸ ' : '  ';
      const label = sanitizeDisplayText(field.label);
      const rawVal = Object.hasOwn(formValues, field.name) ? formValues[field.name] : field.defaultValue;
      let valDisplay: string;
      if (field.kind === 'toggle') {
        valDisplay = Boolean(rawVal) ? '[✓ on]' : '[○ off]';
      } else if (field.kind === 'select') {
        const chosen = typeof rawVal === 'string' && rawVal ? rawVal : (field.options?.[0] ?? '');
        valDisplay = `‹ ${sanitizeDisplayText(chosen)} ›`;
      } else {
        const typed = typeof rawVal === 'string' ? rawVal : '';
        const placeholder = field.placeholder ? sanitizeDisplayText(field.placeholder) : 'enter text';
        valDisplay = isFocused && formEditing
          ? typedText(typed, Math.max(8, w - getDisplayWidth(label) - 4), cursorOf(typed), '▏')
          : sanitizeDisplayText(typed) || `(${placeholder})`;
      }
      lines.push({
        text: clipText(`${prefix}${label}: ${valDisplay}`, w),
        style: { fg: isFocused ? tokens.brand : tokens.text, bold: isFocused },
      });
    });
    const submitFocused = focusedTarget?.kind === 'form-submit';
    const submitLabel = sanitizeDisplayText(s.form.submitLabel || 'Submit');
    lines.push({
      text: clipText(`${submitFocused ? '▸ ' : '  '}[ ${submitLabel} ]`, w),
      style: { fg: submitFocused ? tokens.success : tokens.brand, bold: submitFocused },
    });
    lines.push({ text: '' });
  }

  // 9. Actions widget
  if (s && Array.isArray(s.actions) && s.actions.length > 0) {
    renderedAnyWidget = true;
    lines.push({ text: '✦ actions', style: { fg: tokens.primary, bold: true } });
    s.actions.forEach((act, idx) => {
      const isFocused = focusedTarget?.kind === 'action' && focusedTarget.id === act.id;
      const label = sanitizeDisplayText(act.label);
      const fgColor = act.style === 'danger'
        ? tokens.error
        : act.style === 'primary'
          ? tokens.brand
          : isFocused
            ? tokens.text
            : tokens.textMuted;
      lines.push({
        text: clipText(`${isFocused ? '▸ ' : '  '}${idx + 1}. [${label}]`, w),
        style: { fg: fgColor, bold: isFocused || act.style === 'primary' },
      });
    });
    lines.push({ text: '' });
  }

  // 10. Sandboxed uiHtml notice (never render raw HTML in terminal)
  if (s && typeof s.uiHtml === 'string' && s.uiHtml.trim().length > 0) {
    renderedAnyWidget = true;
    for (const line of wrapLines('The rest of this page is only shown in the web app.', w)) lines.push({ text: line, style: { fg: tokens.textFaint } });
  }

  // 11. Raw plain-text fallback
  if (!renderedAnyWidget && typeof rendered.content === 'string' && rendered.content.length > 0) {
    for (const seg of wrapAsWritten(rendered.content, w)) lines.push({ text: seg, style: { fg: tokens.text } });
  } else if (!renderedAnyWidget) {
    lines.push({ text: 'This page is empty.', style: { fg: tokens.textFaint } });
  }

  return lines;
}

export function buildPanelsModal(input: {
  readonly panels: readonly PluginPanelModalEntry[];
  readonly selectedPanelIndex: number;
  readonly renderedPanel: RenderedPluginPanelData | null;
  readonly loading?: boolean | undefined;
  readonly error?: string | undefined;
  readonly scrollOffset: number;
  readonly onReach?: ((reach: PanelReach) => void) | undefined;
  readonly selectedActionIndex: number;
  readonly activeTabId?: string | undefined;
  readonly formEditing?: boolean | undefined;
  readonly formValues?: Readonly<Record<string, string | boolean>> | undefined;
  readonly cursorOf?: CursorOf | undefined;
  /** The button that the plugin calls dangerous, while it is asked whether it is meant. */
  readonly pressedDanger?: string | undefined;
  readonly statusNotice?: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const clampedPanelIdx = input.panels.length > 0
    ? Math.max(0, Math.min(input.panels.length - 1, input.selectedPanelIndex))
    : 0;
  const activePanel = input.panels[clampedPanelIdx];
  const formEditing = Boolean(input.formEditing);

  // In a text a number is typed.
  const buttons = selectedTextField(input.renderedPanel, input.selectedActionIndex) === undefined
    ? input.renderedPanel?.structured?.actions?.length ?? 0
    : 0;
  const hints: KitHint[] = input.pressedDanger !== undefined ? [['y/⏎', 'press it'], ['n/esc', 'leave it']]
    : formEditing ? [['⏎/esc', 'done']]
    : [
        ['↑↓', 'page'],
        ['tab', 'button or field'],
        ['⏎', 'press'],
        ...(buttons === 0 ? [] : [[buttons === 1 ? '1' : `1-${Math.min(9, buttons)}`, 'press a button'] as const]),
        ['pgup/dn', 'scroll'],
        ['ctrl+r', 'refresh'],
        ['esc', 'close'],
      ];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Pages of Plugins',
    sub: `${input.panels.length} page${input.panels.length === 1 ? '' : 's'}`,
    hints,
    height: fitModalPresetHeight(input.rows, 'workspace'),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const bodyTop = frame.top;
  const innerW = Math.max(1, frame.r - frame.l + 1);
  const twoCol = !frame.canvas.compact && innerW >= 72;

  const noneText = isFailure(input.statusNotice) ? 'No pages to show.' : 'No plugin has a page.';
  const noticeLines = (width: number): PanelLine[] => {
    if (input.pressedDanger !== undefined) {
      const question = `${sanitizeDisplayText(input.pressedDanger)}? The plugin says that this can delete or change something for good. (y/⏎ press it · n/esc leave it)`;
      return wrapLines(question, width).map((line) => ({ text: line, style: { fg: tokens.warning, bold: true } }));
    }
    if (!input.statusNotice) return [];
    const { text, style } = noticeLine(input.statusNotice, tokens);
    return wrapLines(text, width).map((line) => ({ text: line, style }));
  };
  const panelRows: KitRow[] = input.panels.length === 0
    ? [{ label: noneText, muted: true }]
    : input.panels.map((panel, idx) => ({
        mark: panel.hasActions ? '⚡' : '◈',
        markFg: panel.hasActions ? tokens.brand : tokens.info,
        label: sanitizeDisplayText(panel.title || panel.id),
        desc: sanitizeDisplayText(panel.pluginId),
        selected: idx === clampedPanelIdx,
        hitId: `panel:${idx}`,
        of: `${panel.pluginId} ${panel.id}`,
      }));

  if (twoCol) {
    const listW = Math.max(22, Math.min(34, Math.floor(innerW * 0.34)));
    const listX1 = frame.l + listW - 1;
    drawList(frame.canvas, { rows: panelRows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });

    const detailX = listX1 + 3;
    const detailW = Math.max(10, frame.r - detailX + 1);
    const detailH = Math.max(4, frame.bottom - bodyTop + 1);
    const p = inset(frame.canvas, detailX, bodyTop, detailW, detailH);
    const contentW = Math.max(6, p.r - p.l + 1);
    // It stays in sight, however far down the page somebody is.
    const notice = noticeLines(contentW);
    const top = notice.length === 0 ? p.top : insetLines(frame.canvas, p, p.l, p.top, notice) + 1;
    const allLines = input.panels.length === 0 ? [] : buildRenderedPanelContentLines({
      rendered: input.renderedPanel,
      loading: input.loading,
      error: input.error,
      maxWidth: contentW,
      selectedActionIndex: input.selectedActionIndex,
      activeTabId: input.activeTabId,
      formEditing,
      formValues: input.formValues ?? {},
      cursorOf: input.cursorOf,
      tokens,
    });

    const { shown, countText, reach } = shownPart(allLines, Math.max(1, p.bottom - top + 1), input.scrollOffset);
    insetLines(frame.canvas, p, p.l, top, shown);
    frame.hintRight = countText;
    input.onReach?.(reach);
  } else {
    let curTop = bodyTop;
    if (activePanel && curTop <= frame.bottom) {
      const headerLabel = `${clampedPanelIdx + 1} of ${input.panels.length}: ${sanitizeDisplayText(`${activePanel.title || activePanel.id} (${activePanel.pluginId})`)}`;
      frame.canvas.put(frame.l, curTop, clipText(headerLabel, innerW), { fg: tokens.brand, bold: true });
      curTop += 1;
    }
    for (const { text, style } of noticeLines(innerW)) {
      if (curTop > frame.bottom) break;
      frame.canvas.put(frame.l, curTop, text, style);
      curTop += 1;
    }
    const allLines = input.panels.length === 0
      ? [{ text: noneText, style: { fg: tokens.textMuted } }]
      : buildRenderedPanelContentLines({
          rendered: input.renderedPanel,
          loading: input.loading,
          error: input.error,
          maxWidth: innerW,
          selectedActionIndex: input.selectedActionIndex,
          activeTabId: input.activeTabId,
          formEditing,
          formValues: input.formValues ?? {},
          cursorOf: input.cursorOf,
          tokens,
        });
    const { shown, countText, reach } = shownPart(allLines, Math.max(1, frame.bottom - curTop + 1), input.scrollOffset);
    shown.forEach((line, idx) => {
      const y = curTop + idx;
      if (y <= frame.bottom) {
        frame.canvas.put(frame.l, y, clipText(line.text, innerW), line.style);
      }
    });
    frame.hintRight = countText;
    input.onReach?.(reach);
  }

  return finishModal(frame);
}
