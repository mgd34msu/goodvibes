import { AUTONOMY_LEVEL_SPECS, type AutonomyLevel } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { stripAllAnsi } from './ansi-sanitize.ts';
import { stringToLine, type SurfaceLayer } from './cell-grid.ts';
import type { PickerItem } from './palette.ts';
import type { BookmarkRecord } from './selection-clipboard.ts';
import { formatSemanticDiffChip, type SemanticDiffSummary } from './semantic-diff.ts';
import {
  beginModal,
  clipText,
  computeModalFrameLayout,
  drawKeycap,
  drawList,
  drawMeter,
  drawTabs,
  finishModal,
  gradientAt,
  inset,
  insetLines,
  NARROW_MODAL_BREAKPOINT,
  resolveKitTokens,
  scrollCountText,
  searchRow,
  tailText,
  wrapLines,
  type InsetLine,
  type KitHint,
  type KitRow,
} from './surface-kit.ts';
import { getThemeTokens, type TuiThemePalette, type TuiThemeTokens } from './themes.ts';
import { getDisplayWidth, wrapAnsiLine } from './width.ts';

function safeIsoTimestamp(value: unknown): string {
  const d = new Date(typeof value === 'number' || typeof value === 'string' ? value : NaN);
  return Number.isNaN(d.getTime()) ? 'invalid-date' : d.toISOString();
}

function safeIsoTime(value: unknown): string {
  const iso = safeIsoTimestamp(value);
  return iso === 'invalid-date' ? '--:--:--' : iso.slice(11, 19);
}

/**
 * Full port of GoodVibes v3 (`main:terminal-shell/src/renderer/*`) workspace modals onto
 * `surface-kit.ts`:
 * - Soft `brand -> brandEnd` horizontal RGB gradient `▄` top cap, `backgroundPanel` `▀` bottom cap
 * - Horizontal `brand -> brandEnd` RGB gradient selection bars with bold `selectedListItemText` ink
 * - Two-column split layout (`cols >= 90`) with elevated `inset` (`backgroundElement`) detail/help/preview panes
 * - Live `▏` search rows, `✦` lowercase section headers, bold keycap hint chips, and hit targets
 */

export interface SurfaceModalBuildOptions {
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly bodyLines: readonly string[];
  readonly scrollOffset?: number | undefined;
  readonly footerHint?: string | undefined;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}

export function computeModalBodyHeight(rows: number): number {
  const topY = Math.max(1, Math.round(rows * 0.08));
  const h = Math.max(5, rows - topY * 2);
  return Math.max(1, h - 6);
}

function sanitizeModalInput(text: string): string {
  return stripAllAnsi(text).replace(/[\r\n\t]+/g, ' ');
}

function parseFooterHints(footerHint?: string): KitHint[] {
  if (!footerHint) return [['↑↓', 'move'], ['⏎', 'select'], ['esc', 'close']];
  const parts = footerHint.split('·').map((s) => s.trim()).filter(Boolean);
  const out: KitHint[] = [];
  for (const p of parts) {
    const sp = p.indexOf(' ');
    if (sp > 0) out.push([p.slice(0, sp), p.slice(sp + 1).trim()]);
    else out.push(['', p]);
  }
  return out.length > 0 ? out : [['esc', 'close']];
}

function fitModalHeight(screenRows: number, desiredBodyRows: number, hintRows = 1, extraChrome = 6): number {
  const topY = Math.max(1, Math.round(screenRows * 0.08));
  const maxH = Math.max(5, screenRows - topY * 2);
  const desired = desiredBodyRows + extraChrome + Math.max(0, hintRows - 1);
  return Math.max(9, Math.min(maxH, desired));
}

function drawAutonomyBar(
  canvas: ReturnType<typeof beginModal>['canvas'],
  x: number,
  y: number,
  maxWidth: number,
  clamped: number,
  tick: number,
  tokens: TuiThemeTokens,
  bg?: string,
  showLabels = false,
): number {
  const stopColors = [tokens.info, tokens.primary, tokens.accent, tokens.warning, '#f5a97a', tokens.error];
  const shortLabels = ['off', 'low', 'med', 'high', 'max', 'YOLO!'];
  const isYolo = clamped === AUTONOMY_LEVEL_SPECS.length - 1;
  const segW = Math.max(3, Math.min(11, Math.floor((maxWidth - 8) / 5)));
  const dotPositions: number[] = [];
  let sx = x;
  AUTONOMY_LEVEL_SPECS.forEach((_spec, idx) => {
    const filled = idx <= clamped;
    const segColor = isYolo
      ? ((idx + tick) % 2 === 0 ? tokens.error : '#ff4fd8')
      : (stopColors[idx] ?? tokens.primary);
    if (idx > 0) {
      for (let k = 0; k < segW; k += 1) {
        const barFg = filled
          ? (isYolo ? segColor : gradientAt(stopColors[idx - 1] ?? tokens.primary, segColor, k, segW))
          : tokens.borderActive;
        sx = canvas.put(sx, y, filled ? '━' : '┄', { fg: barFg, bold: filled && isYolo, ...(bg ? { bg } : {}) });
      }
    }
    dotPositions.push(sx);
    const dotChar = idx === clamped ? '◉' : filled ? '●' : '○';
    sx = canvas.put(sx, y, dotChar, { fg: filled ? segColor : tokens.borderActive, bold: idx === clamped, ...(bg ? { bg } : {}) });
  });
  if (showLabels) {
    let lastEnd = x - 1;
    dotPositions.forEach((dx, idx) => {
      const lbl = shortLabels[idx] ?? '';
      const start = Math.max(lastEnd + 1, Math.max(x, dx - Math.floor(lbl.length / 2)));
      if (start + lbl.length <= x + maxWidth) {
        const active = idx === clamped;
        const lblColor = active
          ? (isYolo ? ((tick % 2 === 0) ? tokens.error : '#ff4fd8') : (stopColors[idx] ?? tokens.brand))
          : tokens.textFaint;
        lastEnd = canvas.put(start, y + 1, lbl, { fg: lblColor, bold: active, ...(bg ? { bg } : {}) });
      }
    });
    return 2;
  }
  return 1;
}

function wrapSurfaceModalBodyLines(
  bodyLines: readonly string[],
  cols: number,
  rows: number,
): string[] {
  const layout = computeModalFrameLayout(cols, rows, { center: true });
  const wrapWidth = Math.max(1, layout.innerWidth);
  const wrappedLines: string[] = [];
  for (const rawLine of bodyLines) {
    if (rawLine.length === 0) {
      wrappedLines.push('');
      continue;
    }
    const hasTwoSpaceIndent = rawLine.startsWith('  ') && wrapWidth >= 6;
    if (hasTwoSpaceIndent) {
      const content = rawLine.slice(2);
      const segs = wrapAnsiLine(content, wrapWidth - 2);
      if (segs.length === 0) {
        wrappedLines.push('');
      } else {
        for (const seg of segs) wrappedLines.push(`  ${seg}`);
      }
    } else {
      const segs = wrapAnsiLine(rawLine, wrapWidth);
      if (segs.length === 0) wrappedLines.push('');
      else for (const seg of segs) wrappedLines.push(seg);
    }
  }
  return wrappedLines;
}

interface SurfaceModalLayoutResolution {
  readonly wrappedLines: readonly string[];
  readonly modalHeight: number;
  readonly hints: readonly KitHint[];
  readonly maxRows: number;
  readonly maxScroll: number;
}

function resolveSurfaceModalLayout(
  bodyLines: readonly string[],
  cols: number,
  rows: number,
  footerHint?: string | undefined,
): SurfaceModalLayoutResolution {
  const wrappedLines = wrapSurfaceModalBodyLines(bodyLines, cols, rows);
  const desiredBody = Math.max(6, wrappedLines.length);

  const measureForHints = (hints: readonly KitHint[]): {
    readonly modalHeight: number;
    readonly maxRows: number;
    readonly maxScroll: number;
  } => {
    const initialHeight = fitModalHeight(rows, desiredBody);
    const initialLayout = computeModalFrameLayout(cols, rows, {
      hints,
      height: initialHeight,
      center: true,
    });
    const modalHeight = fitModalHeight(rows, desiredBody, Math.max(1, initialLayout.hintRows.length));
    const layout = computeModalFrameLayout(cols, rows, {
      hints,
      height: modalHeight,
      center: true,
    });
    const maxRows = layout.bodyHeight;
    const maxScroll = maxRows > 0 ? Math.max(0, wrappedLines.length - maxRows) : 0;
    return { modalHeight, maxRows, maxScroll };
  };

  if (footerHint !== undefined) {
    const hints = parseFooterHints(footerHint);
    const measured = measureForHints(hints);
    return { wrappedLines, hints, ...measured };
  }

  const noScrollHints = parseFooterHints('esc close · ⏎ close');
  const noScrollMeasured = measureForHints(noScrollHints);
  if (wrappedLines.length <= noScrollMeasured.maxRows) {
    return { wrappedLines, hints: noScrollHints, ...noScrollMeasured };
  }

  const scrollHints = parseFooterHints('↑↓ scroll · esc close · ⏎ close');
  const scrollMeasured = measureForHints(scrollHints);
  return { wrappedLines, hints: scrollHints, ...scrollMeasured };
}

/** Measure wrapped body rows and maximum scroll offset for a `buildSurfaceModalLayer` modal. */
export function measureSurfaceModalScroll(
  bodyLines: readonly string[],
  cols: number,
  rows: number,
  footerHint?: string | undefined,
): { readonly totalWrappedRows: number; readonly maxRows: number; readonly maxScroll: number } {
  const resolved = resolveSurfaceModalLayout(bodyLines, cols, rows, footerHint);
  return {
    totalWrappedRows: resolved.wrappedLines.length,
    maxRows: resolved.maxRows,
    maxScroll: resolved.maxScroll,
  };
}

/**
 * Construct a dimmed centered `SurfaceLayer` using `surface-kit.ts` (`brand -> brandEnd` gradient
 * `▄` top cap, `backgroundPanel` fill, `✦ Title` + `esc` keycap, keycap footer hints).
 */
export function buildSurfaceModalLayer(opts: SurfaceModalBuildOptions): SurfaceLayer {
  const tokens = resolveKitTokens(opts.tokens, opts.isLight);
  const resolved = resolveSurfaceModalLayout(opts.bodyLines, opts.cols, opts.rows, opts.footerHint);
  const { wrappedLines } = resolved;
  const frame = beginModal(opts.cols, opts.rows, {
    title: opts.title,
    sub: opts.subtitle,
    hints: resolved.hints,
    height: resolved.modalHeight,
    center: true,
    tokens,
    isLight: opts.isLight,
  });
  const innerW = Math.min(frame.canvas.width - frame.l, frame.r - frame.l + 1);
  const maxRows = Math.min(frame.canvas.height - 1 - frame.top, frame.bottom - frame.top + 1);
  if (innerW > 0 && maxRows > 0 && frame.canvas.width > 0) {
    const maxScroll = Math.max(0, wrappedLines.length - maxRows);
    const clampedOffset = Math.max(0, Math.min(maxScroll, Math.floor(opts.scrollOffset ?? 0)));
    let visibleLines: readonly string[];
    if (wrappedLines.length > maxRows) {
      const remainingBelow = wrappedLines.length - (clampedOffset + maxRows - 1);
      if (remainingBelow > 1) {
        visibleLines = [
          ...wrappedLines.slice(clampedOffset, clampedOffset + maxRows - 1),
          `… (+${remainingBelow} more ${remainingBelow === 1 ? 'line' : 'lines'} below — ↑↓ scroll)`,
        ];
      } else {
        visibleLines = wrappedLines.slice(clampedOffset, clampedOffset + maxRows);
      }
      frame.hintRight = `${clampedOffset + 1}-${Math.min(wrappedLines.length, clampedOffset + maxRows)}/${wrappedLines.length}`;
    } else {
      visibleLines = wrappedLines;
    }
    for (let i = 0; i < visibleLines.length; i += 1) {
      const y = frame.top + i;
      const row = frame.canvas.lines[y];
      if (!row || y <= 0 || y >= frame.canvas.height - 1) continue;
      const parsed = stringToLine(visibleLines[i]!, { width: innerW, chrome: true });
      for (let x = 0; x < innerW; x += 1) {
        const cx = frame.l + x;
        if (cx < 0 || cx >= frame.canvas.width) break;
        const cell = parsed[x];
        if (!cell) continue;
        row[cx] = {
          ...cell,
          fg: cell.fg || tokens.text,
          bg: cell.bg || tokens.backgroundPanel,
          chrome: true,
        };
      }
    }
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 0. Two-Column Command Palette (`Ctrl+K` / `/menu`) — port of `main:command-palette.ts`
// ---------------------------------------------------------------------------

export function buildCommandPaletteModal(input: {
  readonly title: string;
  readonly placeholder?: string | undefined;
  readonly query: string;
  readonly items: readonly PickerItem[];
  readonly totalItemCount?: number | undefined;
  readonly selectedIndex: number;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const clamped = input.items.length > 0 ? Math.max(0, Math.min(input.items.length - 1, input.selectedIndex)) : 0;
  const focused = input.items[clamped];

  // Build grouped KitRow list with `✦ section` headers first so modal height fits content tightly
  const rows: KitRow[] = [];
  let lastCat: string | undefined;
  input.items.forEach((item, idx) => {
    const cat = item.category ?? 'actions';
    if (cat !== lastCat) {
      rows.push({ header: cat });
      lastCat = cat;
    }
    const slashMatch = /\(\/([a-z0-9-]+)\)$/.exec(item.label);
    const cleanLabel = slashMatch ? item.label.slice(0, slashMatch.index).trim() : item.label;
    const rightText = slashMatch
      ? `/${slashMatch[1]}`
      : item.label.startsWith('/')
        ? undefined
        : item.id.startsWith('cmd:')
          ? `/${item.id.slice(4)}`
          : undefined;
    rows.push({
      label: cleanLabel,
      right: rightText,
      selected: idx === clamped,
      hitId: `picker:${idx}`,
    });
  });
  if (rows.length === 0) {
    rows.push({ label: `Nothing matches "${sanitizeModalInput(input.query)}".`, muted: true });
  }

  // Lock palette height to the unfiltered pool so typing/clearing search never jumps the modal vertically
  const stableItemCount = input.totalItemCount ?? input.items.length;
  const desiredBody = Math.max(12, Math.min(22, stableItemCount + 5));
  const frame = beginModal(input.cols, input.rows, {
    title: input.title,
    hints: [['↑↓', 'move'], ['⏎', 'run'], ['tab', 'fill'], ['ctrl+u', 'clear'], ['esc', 'close']],
    height: fitModalHeight(input.rows, desiredBody),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  const totalCount = `${input.items.length} item${input.items.length === 1 ? '' : 's'}`;
  searchRow(frame, frame.top, input.query, input.placeholder ?? 'Type a command, modal, setting, or key', totalCount);

  const bodyTop = frame.top + 2;

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const innerW = frame.r - frame.l + 1;
    const detailW = Math.max(28, Math.floor(innerW * 0.38));
    const listX1 = frame.r - detailW - 3;
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);

    const slashMatch = focused ? /\(\/([a-z0-9-]+)\)$/.exec(focused.label) : null;
    const cleanTitle = focused ? (slashMatch ? focused.label.slice(0, slashMatch.index).trim() : focused.label) : '';
    const cmdChip = focused
      ? (slashMatch ? `/${slashMatch[1]}` : focused.id.startsWith('cmd:') ? `/${focused.id.slice(4)}` : focused.label.startsWith('/') ? focused.label : '')
      : '';
    const detailLines: InsetLine[] = focused
      ? [
          { text: cleanTitle, style: { fg: tokens.text, bold: true } },
          { text: [focused.category, cmdChip].filter(Boolean).join(' · '), style: { fg: tokens.brand } },
          { text: '' },
          { text: focused.detail ?? 'Press Enter to run this action.', style: { fg: tokens.textMuted } },
        ]
      : [{ text: 'Type to search commands, modals, settings, and shortcuts.', style: { fg: tokens.textMuted } }];
    const cardH = Math.min(Math.max(3, frame.bottom - bodyTop + 1), Math.max(7, detailLines.length + 4));
    const p = inset(frame.canvas, listX1 + 3, bodyTop, detailW, cardH);
    insetLines(frame.canvas, p, p.l, p.top, detailLines);
  } else {
    const summaryRows = focused?.detail ? 2 : 0;
    const listBottom = Math.max(bodyTop, frame.bottom - summaryRows);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: listBottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
    if (focused?.detail && listBottom + 2 <= frame.bottom) {
      frame.canvas.put(frame.l, frame.bottom, clipText(focused.detail, frame.r - frame.l + 1), { fg: tokens.textMuted });
    }
  }
  return finishModal(frame);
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

const CONTEXT_INSPECTOR_HINTS: readonly KitHint[] = [
  ['↑↓', 'scroll'],
  ['c', 'compact now'],
  ['esc', 'close'],
];

export function computeContextInspectorMaxScrollBack(
  messageCount: number,
  maxBodyRows: number,
  warnCompact: boolean,
): number {
  const visibleRows = Math.max(1, maxBodyRows - contextInspectorHeaderLines(warnCompact));
  return Math.max(0, messageCount - visibleRows);
}

/** Measure exact visible message rows and maximum `scrollBack` for `buildContextInspectorModal`. */
export function measureContextInspectorScroll(
  messageCount: number,
  cols: number,
  rows: number,
  warnCompact: boolean,
): { readonly maxBodyRows: number; readonly maxScrollBack: number } {
  const headerRowsCount = contextInspectorHeaderLines(warnCompact);
  const desiredBody = Math.max(7, headerRowsCount + Math.max(1, messageCount));
  const layout = computeModalFrameLayout(cols, rows, {
    hints: CONTEXT_INSPECTOR_HINTS,
    height: fitModalHeight(rows, desiredBody),
    center: true,
  });
  let y = layout.top + 2;
  if (warnCompact && y <= layout.bottom) y += 1;
  y += 1;
  const maxBodyRows = Math.max(1, layout.bottom - y + 1);
  const maxScrollBack = Math.max(0, messageCount - maxBodyRows);
  return { maxBodyRows, maxScrollBack };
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
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const totalMsgTokens = input.messages.reduce((a, m) => a + m.tokens, 0);
  const totalTokens = input.systemTokens + input.toolSchemaTokens + totalMsgTokens;
  const frac = input.contextWindow > 0 ? totalTokens / input.contextWindow : 0;
  const pct = frac * 100;
  const warnCompact = pct >= 80;

  const headerRowsCount = contextInspectorHeaderLines(warnCompact);
  const desiredBody = Math.max(7, headerRowsCount + Math.max(1, input.messages.length));
  const frame = beginModal(input.cols, input.rows, {
    title: 'Context Inspector',
    sub: `${input.messages.length} messages`,
    cap: warnCompact ? 'warning' : 'brand',
    hints: CONTEXT_INSPECTOR_HINTS,
    height: fitModalHeight(input.rows, desiredBody),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const innerW = frame.r - frame.l + 1;
  let y = frame.top;
  const meterW = Math.min(36, Math.max(10, Math.floor(innerW * 0.4)));
  drawMeter(frame.canvas, frame.l, y, meterW, frac, {
    fillColor: warnCompact ? tokens.warning : tokens.brand,
    gradient: !warnCompact,
  });
  frame.canvas.put(
    frame.l + meterW + 2,
    y,
    clipText(
      `Total: ${totalTokens.toLocaleString()} / ${input.contextWindow.toLocaleString()} tokens (${pct.toFixed(1)}%)${input.lastRequestTokens ? ` · last req ${input.lastRequestTokens.toLocaleString()}` : ''}`,
      Math.max(1, innerW - meterW - 2),
    ),
    { fg: tokens.text, bold: true },
  );
  y += 1;
  frame.canvas.put(
    frame.l,
    y,
    clipText(`Breakdown: system ${input.systemTokens.toLocaleString()} · tools ${input.toolSchemaTokens.toLocaleString()} · messages ${totalMsgTokens.toLocaleString()}`, innerW),
    { fg: tokens.textMuted },
  );
  y += 1;
  if (warnCompact && y <= frame.bottom) {
    frame.canvas.put(
      frame.l,
      y,
      clipText('▲ Context >= 80% full — run /compact to reclaim window headroom.', innerW),
      { fg: tokens.warning, bold: true },
    );
    y += 1;
  }
  y += 1;

  const maxBodyRows = Math.max(1, frame.bottom - y + 1);
  const maxScrollBack = Math.max(0, input.messages.length - maxBodyRows);
  const scrollBack = Math.max(0, Math.min(maxScrollBack, input.scrollBack ?? 0));
  const end = Math.max(0, input.messages.length - scrollBack);
  const start = Math.max(0, end - maxBodyRows);
  const listRows: KitRow[] = [];
  for (let i = start; i < end; i += 1) {
    const m = input.messages[i]!;
    const share = input.contextWindow > 0 ? (m.tokens / input.contextWindow) * 100 : 0;
    const heavy = share >= 10;
    listRows.push({
      mark: heavy ? '●' : undefined,
      markFg: tokens.error,
      label: `#${i + 1} [${m.role}] ${m.label}`,
      right: `${m.tokens.toLocaleString()} tok (${share.toFixed(1)}%)`,
      labelFg: heavy ? tokens.error : tokens.text,
    });
  }
  if (listRows.length === 0) {
    listRows.push({ label: 'No messages in this session yet.', muted: true });
  }
  drawList(frame.canvas, { rows: listRows, top: y, bottom: frame.bottom, x0: frame.l, x1: frame.r });
  frame.hintRight = scrollCountText(start, input.messages.length - end);
  return finishModal(frame);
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
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const clamped = input.entries.length > 0 ? Math.max(0, Math.min(input.entries.length - 1, input.selectedIndex)) : 0;
  const focused = input.entries[clamped];
  const frame = beginModal(input.cols, input.rows, {
    title: 'Compaction Preview & History',
    sub: `${input.entries.length} snapshot${input.entries.length === 1 ? '' : 's'}`,
    hints: [['↑↓', 'select'], ['⏎', 'restore snapshot'], ['esc', 'close']],
    height: fitModalHeight(input.rows, Math.max(12, input.entries.length + 4)),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  const rows: KitRow[] = input.entries.length === 0
    ? [{ label: 'No compaction snapshots recorded in this session yet.', muted: true }]
    : input.entries.map((e, idx) => {
        const savingsPct = e.beforeTokens > 0 ? Math.round(((e.beforeTokens - e.afterTokens) / e.beforeTokens) * 100) : 0;
        const gradeStr = e.qualityGrade ? `grade ${e.qualityGrade}` : '';
        return {
          mark: e.trigger === 'manual' ? '◆' : '●',
          markFg: e.trigger === 'manual' ? tokens.brand : tokens.accent,
          label: `[${e.trigger}] ${e.snapshotId.slice(0, 12)} · ${e.beforeMessages}→${e.afterMessages} msgs`,
          right: [`-${savingsPct}%`, gradeStr].filter(Boolean).join(' · '),
          rightFg: savingsPct >= 30 ? tokens.success : tokens.textMuted,
          selected: idx === clamped,
          hitId: `compaction:${idx}`,
        };
      });

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.52);
    const res = drawList(frame.canvas, { rows, top: frame.top, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, frame.top, frame.r - (listX1 + 3) + 1, Math.max(6, frame.bottom - frame.top + 1));
    if (focused) {
      const savingsPct = focused.beforeTokens > 0 ? Math.max(0, (focused.beforeTokens - focused.afterTokens) / focused.beforeTokens) : 0;
      let y = p.top;
      frame.canvas.put(p.l, y, clipText(`Snapshot ${focused.snapshotId.slice(0, 16)}`, p.r - p.l + 1), { fg: tokens.text, bold: true, bg: p.bg });
      y += 1;
      frame.canvas.put(p.l, y, clipText(`${focused.trigger} · ${new Date(focused.createdAt).toLocaleString()}`, p.r - p.l + 1), { fg: tokens.brand, bg: p.bg });
      y += 2;
      if (y <= p.bottom) {
        const mw = Math.min(20, Math.max(8, Math.floor((p.r - p.l + 1) * 0.45)));
        drawMeter(frame.canvas, p.l, y, mw, savingsPct, { gradient: true });
        frame.canvas.put(p.l + mw + 2, y, `${Math.round(savingsPct * 100)}% reclaimed`, { fg: tokens.success, bold: true, bg: p.bg });
        y += 2;
      }
      if (y <= p.bottom) {
        insetLines(frame.canvas, p, p.l, y, [
          { text: `Messages: ${focused.beforeMessages} → ${focused.afterMessages}`, style: { fg: tokens.textMuted } },
          { text: `Tokens: ${focused.beforeTokens.toLocaleString()} → ${focused.afterTokens.toLocaleString()}`, style: { fg: tokens.textMuted } },
          ...(focused.qualityGrade ? [{ text: `Quality: Grade ${focused.qualityGrade}${focused.qualityScore !== undefined ? ` (${Math.round(focused.qualityScore * 100)}%)` : ''}`, style: { fg: tokens.accent } }] : []),
        ]);
      }
    } else {
      insetLines(frame.canvas, p, p.l, p.top, [
        { text: 'Compaction Snapshots', style: { fg: tokens.text, bold: true } },
        { text: '' },
        { text: 'Run /compact when context fills up. Every compaction saves a snapshot you can inspect or restore here.', style: { fg: tokens.textMuted } },
      ]);
    }
  } else {
    const res = drawList(frame.canvas, { rows, top: frame.top, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 3. Two-Column Changes / Diff Review Modal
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

const CHANGES_MODAL_HINTS: readonly KitHint[] = [
  ['tab', 'scope'],
  ['s', 'stage'],
  ['r', 'revert'],
  ['c', 'comment'],
  ['g', 'commit'],
  ['m', 'reviewed'],
  ['←→', 'scroll diff'],
  ['esc', 'close'],
];

/** Measure exact maximum `diffScrollOffset` for the focused file in `buildChangesModal`. */
export function measureChangesDiffMaxScroll(input: {
  readonly files: readonly ChangedFileEntry[];
  readonly selectedIndex: number;
  readonly recentCommits?: readonly string[] | undefined;
  readonly commentDraft?: string | undefined;
  readonly commitDraft?: string | undefined;
  readonly statusNotice?: string | undefined;
  readonly cols: number;
  readonly rows: number;
}): number {
  const clamped = input.files.length > 0 ? Math.max(0, Math.min(input.files.length - 1, input.selectedIndex)) : 0;
  const focused = input.files[clamped];
  const hunks = focused?.hunks;
  if (!hunks || hunks.length <= 1) return 0;

  const maxFileHunks = input.files.reduce((max, f) => Math.max(max, f.hunks?.length ?? 0), 0);
  const commitCount = input.recentCommits?.length ?? 0;
  const desiredBody = Math.max(
    14,
    Math.max(input.files.length + 4, maxFileHunks > 0 ? Math.min(26, maxFileHunks + 8) : commitCount + 7) + 2,
  );
  const layout = computeModalFrameLayout(input.cols, input.rows, {
    hints: CHANGES_MODAL_HINTS,
    height: fitModalHeight(input.rows, desiredBody, 2),
    center: true,
  });
  const bodyTop = layout.top + 2;
  const draftCount = (input.commentDraft !== undefined ? 1 : 0) + (input.commitDraft !== undefined ? 1 : 0);
  const draftStartY = draftCount > 0 ? Math.max(layout.top, layout.bottom - draftCount + 1) : layout.bottom + 1;
  const listBottom = Math.min(layout.bottom, draftCount > 0 ? draftStartY - 1 : layout.bottom);
  if (bodyTop > listBottom) return Math.max(0, hunks.length - 1);

  const innerW = layout.r - layout.l + 1;
  const twoCol = input.cols >= NARROW_MODAL_BREAKPOINT && innerW >= 72;
  let roomLines = 1;
  let wrapW = Math.max(1, innerW - 4);
  if (twoCol) {
    const listW = Math.max(26, Math.floor(innerW * 0.42));
    const listX1 = layout.l + listW - 1;
    const insetW = layout.r - (listX1 + 3) + 1;
    const insetH = Math.max(0, listBottom - bodyTop + 1);
    const insetRoom = Math.max(0, insetH - 2);
    const headerLines = 3 + (input.statusNotice ? 2 : 0) + 1; // path, meta, blank, optional notice, scroll-up indicator
    roomLines = Math.max(1, insetRoom - headerLines);
    wrapW = Math.max(1, insetW - 4);
  } else {
    let curTop = bodyTop;
    if (input.statusNotice && curTop <= listBottom) curTop += 1;
    const availH = Math.max(0, listBottom - curTop + 1);
    if (availH >= 7) {
      const fileCount = Math.max(1, input.files.length);
      const listH = Math.max(3, Math.min(Math.max(3, fileCount), Math.floor(availH * 0.4)));
      const narrowListBottom = Math.min(listBottom, curTop + listH - 1);
      const diffTop = narrowListBottom + 1;
      const diffH = listBottom - diffTop + 1;
      const insetRoom = Math.max(0, diffH - 2);
      roomLines = Math.max(1, insetRoom - 1); // 1 header line in compact diff pane
      wrapW = Math.max(1, innerW - 4);
    } else {
      return 0;
    }
  }

  // Count how many trailing hunks fit inside `roomLines` accounting for wrapping
  let usedLines = 0;
  let tailHunks = 0;
  for (let i = hunks.length - 1; i >= 0; i -= 1) {
    const clean = stripAllAnsi(hunks[i]!);
    const lineCount = clean === '' ? 1 : wrapLines(clean, wrapW).length;
    if (tailHunks > 0 && usedLines + lineCount > roomLines) break;
    usedLines += lineCount;
    tailHunks += 1;
    if (usedLines >= roomLines) break;
  }
  return Math.max(0, hunks.length - Math.max(1, tailHunks));
}

export function buildChangesModal(input: {
  readonly mode?: 'review' | 'workspace' | undefined;
  readonly scope: ChangesViewScope;
  readonly files: readonly ChangedFileEntry[];
  readonly selectedIndex: number;
  readonly diffScrollOffset?: number | undefined;
  readonly recentCommits?: readonly string[] | undefined;
  readonly commentDraft?: string | undefined;
  readonly commitDraft?: string | undefined;
  readonly statusNotice?: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const clamped = input.files.length > 0 ? Math.max(0, Math.min(input.files.length - 1, input.selectedIndex)) : 0;
  const focused = input.files[clamped];
  const totalAdded = input.files.reduce((sum, f) => sum + f.added, 0);
  const totalRemoved = input.files.reduce((sum, f) => sum + f.removed, 0);
  const maxFileHunks = input.files.reduce((max, f) => Math.max(max, f.hunks?.length ?? 0), 0);
  const commitCount = input.recentCommits?.length ?? 0;
  // Lock height across all files & draft toggles in this scope so Up/Down and c/g never jump the modal
  const desiredBody = Math.max(
    14,
    Math.max(input.files.length + 4, maxFileHunks > 0 ? Math.min(26, maxFileHunks + 8) : commitCount + 7) + 2,
  );
  const subLabel = input.files.length > 0
    ? `${input.files.length} file${input.files.length === 1 ? '' : 's'} · +${totalAdded}/-${totalRemoved}`
    : 'clean';
  const frame = beginModal(input.cols, input.rows, {
    title: 'Changes & Diff Review',
    sub: subLabel,
    hints: CHANGES_MODAL_HINTS,
    height: fitModalHeight(input.rows, desiredBody, 2),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const scopes: readonly ChangesViewScope[] = ['working', 'staged', 'head', 'session'];
  if (frame.top <= frame.bottom) {
    drawTabs(
      frame.canvas,
      frame.l,
      frame.top,
      scopes.map((s) => ({ id: s, label: s, active: s === input.scope })),
      frame.r,
    );
  }

  const bodyTop = frame.top + 2;

  const draftLines: string[] = [];
  if (input.commentDraft !== undefined) draftLines.push(`Comment draft: ${sanitizeModalInput(input.commentDraft)}▏`);
  if (input.commitDraft !== undefined) draftLines.push(`Commit message: ${sanitizeModalInput(input.commitDraft)}▏`);
  const draftStartY = draftLines.length > 0 ? Math.max(frame.top, frame.bottom - draftLines.length + 1) : frame.bottom + 1;
  const listBottom = Math.min(frame.bottom, draftLines.length > 0 ? draftStartY - 1 : frame.bottom);

  const fileRows: KitRow[] = input.files.length === 0
    ? [{ label: 'Working tree clean in this scope.', muted: true }]
    : input.files.map((f, idx) => ({
        mark: f.reviewed ? '✓' : f.staged ? '●' : '○',
        markFg: f.reviewed || f.staged ? tokens.success : tokens.textFaint,
        label: f.path,
        right: `+${f.added}/-${f.removed}`,
        rightFg: tokens.textMuted,
        selected: idx === clamped,
        hitId: `file:${idx}`,
      }));

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (bodyTop <= listBottom) {
    if (twoCol) {
      const innerW = frame.r - frame.l + 1;
      const listW = Math.max(26, Math.floor(innerW * 0.42));
      const listX1 = frame.l + listW - 1;
      const res = drawList(frame.canvas, { rows: fileRows, top: bodyTop, bottom: listBottom, x0: frame.l, x1: listX1 });
      frame.hintRight = scrollCountText(res.above, res.below);

      const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(0, listBottom - bodyTop + 1));
      const detail: InsetLine[] = [];
      if (input.statusNotice) {
        detail.push({ text: `✓ ${sanitizeModalInput(input.statusNotice)}`, style: { fg: tokens.success, bold: true } });
        detail.push({ text: '' });
      }
      if (focused) {
        detail.push({ text: focused.path, style: { fg: tokens.text, bold: true } });
        const sem = focused.semanticDiff ? formatSemanticDiffChip(focused.semanticDiff) : '';
        detail.push({
          text: `+${focused.added} / -${focused.removed} · ${focused.staged ? 'staged' : 'unstaged'}${focused.reviewed ? ' · reviewed' : ''}${sem ? ` · ${sem}` : ''}`,
          style: { fg: tokens.brand },
        });
        detail.push({ text: '' });
        if (focused.hunks && focused.hunks.length > 0) {
          const diffStart = Math.max(0, Math.min(Math.max(0, focused.hunks.length - 1), input.diffScrollOffset ?? 0));
          if (diffStart > 0) {
            detail.push({ text: `↑ ${diffStart} lines above (← to scroll up)`, style: { fg: tokens.textFaint } });
          }
          for (const h of focused.hunks.slice(diffStart, diffStart + 28)) {
            const clean = stripAllAnsi(h);
            const fg = clean.startsWith('+')
              ? tokens.success
              : clean.startsWith('-')
                ? tokens.error
                : clean.startsWith('@@')
                  ? tokens.info
                  : tokens.textMuted;
            detail.push({ text: clean, style: { fg } });
          }
        } else {
          detail.push({ text: 'No unified diff hunks available for this file.', style: { fg: tokens.textFaint } });
        }
      } else if (input.recentCommits && input.recentCommits.length > 0) {
        detail.push({ text: 'Recent commits', style: { fg: tokens.text, bold: true } });
        detail.push({ text: '' });
        for (const c of input.recentCommits.slice(0, 6)) detail.push({ text: c, style: { fg: tokens.textMuted } });
      } else {
        detail.push({ text: 'No changed files in this scope.', style: { fg: tokens.textFaint } });
      }
      insetLines(frame.canvas, p, p.l, p.top, detail);
    } else {
      let curTop = bodyTop;
      const innerW = Math.max(1, frame.r - frame.l + 1);
      if (input.statusNotice && curTop <= listBottom) {
        frame.canvas.put(frame.l, curTop, clipText(`✓ ${sanitizeModalInput(input.statusNotice)}`, innerW), { fg: tokens.success, bold: true });
        curTop += 1;
      }
      const availH = Math.max(0, listBottom - curTop + 1);
      if (focused && availH >= 7) {
        const listH = Math.max(3, Math.min(Math.max(3, fileRows.length), Math.floor(availH * 0.4)));
        const narrowListBottom = Math.min(listBottom, curTop + listH - 1);
        const res = drawList(frame.canvas, { rows: fileRows, top: curTop, bottom: narrowListBottom, x0: frame.l, x1: frame.r });
        frame.hintRight = scrollCountText(res.above, res.below);
        const diffTop = narrowListBottom + 1;
        const diffH = listBottom - diffTop + 1;
        if (diffH >= 3) {
          const p = inset(frame.canvas, frame.l, diffTop, innerW, diffH);
          const detail: InsetLine[] = [
            { text: `${focused.path} (+${focused.added}/-${focused.removed})`, style: { fg: tokens.brand, bold: true } },
          ];
          if (focused.hunks && focused.hunks.length > 0) {
            const diffStart = Math.max(0, Math.min(Math.max(0, focused.hunks.length - 1), input.diffScrollOffset ?? 0));
            for (const h of focused.hunks.slice(diffStart, diffStart + Math.max(1, diffH - 2))) {
              const clean = stripAllAnsi(h);
              const fg = clean.startsWith('+')
                ? tokens.success
                : clean.startsWith('-')
                  ? tokens.error
                  : clean.startsWith('@@')
                    ? tokens.info
                    : tokens.textMuted;
              detail.push({ text: clean, style: { fg } });
            }
          } else {
            detail.push({ text: 'No unified diff hunks available for this file.', style: { fg: tokens.textFaint } });
          }
          insetLines(frame.canvas, p, p.l, p.top, detail);
        }
      } else {
        const res = drawList(frame.canvas, { rows: fileRows, top: curTop, bottom: listBottom, x0: frame.l, x1: frame.r });
        frame.hintRight = scrollCountText(res.above, res.below);
      }
    }
  }

  draftLines.forEach((line, idx) => {
    const dy = draftStartY + idx;
    if (dy > 0 && dy <= frame.bottom && dy < frame.canvas.height - 1) {
      frame.canvas.put(frame.l, dy, clipText(line, Math.max(1, frame.r - frame.l + 1)), { fg: tokens.warning, bold: true });
    }
  });
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 4. Two-Column Bookmarks Modal
// ---------------------------------------------------------------------------

export function filterBookmarks(items: readonly BookmarkRecord[], query: string): BookmarkRecord[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  const score = (b: BookmarkRecord): number => {
    const lbl = b.label.toLowerCase();
    const key = b.key.toLowerCase();
    if (key === q || lbl === q) return 100;
    if (lbl.startsWith(q) || key.startsWith(q)) return 80;
    if (lbl.includes(q)) return 60;
    if (key.includes(q)) return 50;
    return 0;
  };
  return items
    .map((b) => ({ b, s: score(b) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.b);
}

export function buildBookmarksModal(input: {
  readonly items: readonly BookmarkRecord[];
  readonly query: string;
  readonly selectedIndex: number;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const filtered = filterBookmarks(input.items, input.query);
  const frame = beginModal(input.cols, input.rows, {
    title: 'Bookmarks & Saved Blocks',
    hints: [['↑↓', 'move'], ['⏎', 'copy'], ['ctrl+d', 'remove'], ['ctrl+u', 'clear'], ['esc', 'close']],
    height: fitModalHeight(input.rows, Math.max(12, input.items.length + 4)),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  searchRow(frame, frame.top, input.query, 'Filter bookmarks by label or key', `${filtered.length} saved`);

  const bodyTop = frame.top + 2;
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];
  const rows: KitRow[] = filtered.length === 0
    ? [{ label: 'No bookmarks yet. Press b on a Work Tree block or use Block Actions.', muted: true }]
    : filtered.map((b, idx) => ({
        label: b.label,
        right: b.key,
        selected: idx === clamped,
        hitId: `bookmark:${idx}`,
      }));

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.56);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(3, frame.bottom - bodyTop + 1));
    const lines: InsetLine[] = focused
      ? [
          { text: focused.label, style: { fg: tokens.text, bold: true } },
          { text: focused.key, style: { fg: tokens.brand } },
          { text: '' },
          ...(focused.savedPath ? [{ text: `Saved file: ${focused.savedPath}`, style: { fg: tokens.textMuted } }] : []),
          { text: `Saved: ${new Date(focused.createdAt).toLocaleString()}`, style: { fg: tokens.textFaint } },
        ]
      : [{ text: 'Select a bookmark to inspect its saved path and key.', style: { fg: tokens.textFaint } }];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 5. Two-Column MCP Workspace Modal
// ---------------------------------------------------------------------------

export interface McpWorkspaceServerEntry {
  readonly id: string;
  readonly transport: 'stdio' | 'http' | 'sse';
  readonly scope: 'project' | 'global';
  readonly status: 'connected' | 'disconnected' | 'error';
  readonly toolCount: number;
  readonly target: string;
  readonly oauthConnected?: boolean | undefined;
}

export function filterMcpServers(
  servers: readonly McpWorkspaceServerEntry[],
  query: string,
): McpWorkspaceServerEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...servers];
  const score = (s: McpWorkspaceServerEntry): number => {
    const id = s.id.toLowerCase();
    const target = s.target.toLowerCase();
    if (id === q) return 100;
    if (id.startsWith(q)) return 85;
    if (id.includes(q)) return 70;
    if (target.includes(q)) return 40;
    return 0;
  };
  return servers
    .map((s) => ({ s, sc: score(s) }))
    .filter((x) => x.sc > 0)
    .sort((a, b) => b.sc - a.sc)
    .map((x) => x.s);
}

export function buildMcpWorkspaceModal(input: {
  readonly mode: 'browse' | 'form';
  readonly servers: readonly McpWorkspaceServerEntry[];
  readonly query: string;
  readonly selectedIndex: number;
  readonly confirmRemoveId?: string | undefined;
  readonly statusNotice?: string | undefined;
  readonly form?: {
    readonly editingId?: string | undefined;
    readonly name: string;
    readonly scope: 'project' | 'global';
    readonly transport: 'stdio' | 'http' | 'sse';
    readonly target: string;
    readonly focusedField: 0 | 1 | 2 | 3;
  } | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  if (input.mode === 'form' && input.form) {
    const f = input.form;
    const noticeText = input.statusNotice ? sanitizeModalInput(input.statusNotice) : '';
    const frame = beginModal(input.cols, input.rows, {
      title: 'MCP Workspace',
      crumbs: [f.editingId ? `Edit ${f.editingId}` : 'Add Server'],
      hints: [['tab', 'next field'], ['←→', 'cycle'], ['⏎', 'save'], ['esc', 'back']],
      width: Math.min(76, Math.max(44, input.cols - 6)),
      height: fitModalHeight(input.rows, noticeText ? 10 : 6),
      center: true,
      tokens,
      isLight: input.isLight,
    });
    const innerW = Math.max(12, frame.r - frame.l + 1);
    const maxValW = Math.max(10, innerW - 20);
    const formatEditable = (raw: string, focused: boolean): string => {
      const clean = sanitizeModalInput(raw);
      if (!clean) return focused ? '(required)▏' : '(required)';
      if (focused) {
        const avail = Math.max(1, maxValW - 1);
        const visible = getDisplayWidth(clean) > avail
          ? `…${tailText(clean, Math.max(1, avail - 1))}`
          : clean;
        return `${visible}▏`;
      }
      return clipText(clean, maxValW);
    };
    const rows: KitRow[] = [
      { label: 'Name', right: formatEditable(f.name, f.focusedField === 0), selected: f.focusedField === 0, hitId: 'mcp-field:0' },
      { label: 'Scope', right: `◀ ${f.scope} ▶`, selected: f.focusedField === 1, hitId: 'mcp-field:1' },
      { label: 'Transport', right: `◀ ${f.transport} ▶`, selected: f.focusedField === 2, hitId: 'mcp-field:2' },
      { label: 'Command / URL', right: formatEditable(f.target, f.focusedField === 3), selected: f.focusedField === 3, hitId: 'mcp-field:3' },
    ];
    const formBottom = Math.min(frame.bottom, frame.top + rows.length - 1);
    drawList(frame.canvas, { rows, top: frame.top, bottom: formBottom, x0: frame.l, x1: frame.r });
    if (noticeText && formBottom + 1 <= frame.bottom) {
      const noticeFg = /failed|error/i.test(noticeText)
        ? tokens.error
        : /redacted|required|warn/i.test(noticeText)
          ? tokens.warning
          : /saving|connecting|refresh/i.test(noticeText)
            ? tokens.brand
            : tokens.success;
      const cardTop = formBottom + 2;
      const cardH = frame.bottom - cardTop + 1;
      if (cardH >= 3) {
        const p = inset(frame.canvas, frame.l, cardTop, innerW, cardH);
        insetLines(frame.canvas, p, p.l, p.top, [
          { text: noticeText, style: { fg: noticeFg, bold: true } },
        ]);
      } else {
        const noticeRow = Math.min(frame.bottom, formBottom + 1);
        const wrapped = wrapLines(noticeText, innerW);
        let y = noticeRow;
        for (const wl of wrapped) {
          if (y > frame.bottom) break;
          frame.canvas.put(frame.l, y, clipText(wl, innerW), { fg: noticeFg, bold: true });
          y += 1;
        }
      }
    }
    return finishModal(frame);
  }

  const filtered = filterMcpServers(input.servers, input.query);
  const frame = beginModal(input.cols, input.rows, {
    title: 'MCP Workspace',
    hints: [['ctrl+n', 'add'], ['ctrl+e', 'edit'], ['ctrl+d', 'del'], ['ctrl+o', 'import'], ['ctrl+r', 'reload'], ['esc', 'close']],
    height: fitModalHeight(input.rows, Math.max(14, input.servers.length + 5)),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  searchRow(frame, frame.top, input.query, 'Filter MCP servers by id or target', `${filtered.length} servers`);

  const bodyTop = frame.top + 2;
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];
  const rows: KitRow[] = filtered.length === 0
    ? [{ label: 'No MCP servers configured. Press Ctrl+N to add or Ctrl+O to import .mcp.json.', muted: true }]
    : filtered.map((s, idx) => ({
        mark: s.status === 'connected' ? '●' : s.status === 'error' ? '✕' : '○',
        markFg: s.status === 'connected' ? tokens.success : s.status === 'error' ? tokens.error : tokens.textFaint,
        label: s.id,
        desc: `${s.transport} · ${s.scope}`,
        right: `${s.toolCount} tools`,
        selected: idx === clamped,
        danger: input.confirmRemoveId === s.id,
        hitId: `mcp:${idx}`,
      }));

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.54);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(3, frame.bottom - bodyTop + 1));
    const noticeLines: InsetLine[] = input.statusNotice
      ? [{ text: `✓ ${sanitizeModalInput(input.statusNotice)}`, style: { fg: tokens.success, bold: true } }, { text: '' }]
      : [];
    const confirmLines: InsetLine[] = focused && input.confirmRemoveId === focused.id
      ? [{ text: `⚠ Remove "${focused.id}"? Press y or Enter to confirm, or n / Esc to cancel.`, style: { fg: tokens.error, bold: true } }, { text: '' }]
      : [];
    const lines: InsetLine[] = [
      ...confirmLines,
      ...noticeLines,
      ...(focused
        ? [
            { text: focused.id, style: { fg: tokens.text, bold: true } },
            { text: `${focused.transport} · ${focused.scope} · ${focused.status}`, style: { fg: tokens.brand } },
            { text: '' },
            { text: `Target: ${redactLocalText(focused.target)}`, style: { fg: tokens.textMuted } },
            { text: `Tools discovered: ${focused.toolCount}`, style: { fg: tokens.textMuted } },
            ...(focused.oauthConnected ? [{ text: 'OAuth: connected', style: { fg: tokens.success } }] : []),
          ]
        : [{ text: 'MCP servers run out-of-process and expose tools gated by PolicyGate.', style: { fg: tokens.textFaint } }]),
    ];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    let curTop = bodyTop;
    const innerW = Math.max(1, frame.r - frame.l + 1);
    if (input.confirmRemoveId && curTop <= frame.bottom) {
      const confirmBanner = `⚠ Remove "${input.confirmRemoveId}"? Press y/Enter to confirm, n/Esc to cancel.`;
      frame.canvas.put(frame.l, curTop, clipText(confirmBanner, innerW), { fg: tokens.error, bold: true });
      curTop += 1;
    }
    if (input.statusNotice && curTop <= frame.bottom) {
      frame.canvas.put(frame.l, curTop, clipText(`✓ ${sanitizeModalInput(input.statusNotice)}`, innerW), { fg: tokens.success, bold: true });
      curTop += 1;
    }
    const res = drawList(frame.canvas, { rows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 6. Two-Column Model Workspace Modal
// ---------------------------------------------------------------------------

export type ModelGroupBy = 'provider' | 'family' | 'pricingTier' | 'qualityTier';
export type ModelCategoryFilter = 'all' | 'free' | 'paid' | 'subscription';

export interface ModelCatalogSyntheticMeta {
  readonly canonicalId: string;
  readonly backendCount: number;
  readonly configuredBackendCount: number;
  readonly backends: readonly {
    readonly id: string;
    readonly provider: string;
    readonly available: boolean;
  }[];
}

export interface ModelCatalogEntry {
  readonly id: string;
  readonly bareModelName?: string | undefined;
  readonly provider: string;
  readonly providerDisplayName?: string | undefined;
  readonly displayName?: string | undefined;
  readonly family?: string | undefined;
  readonly pricingTier?: 'free' | 'paid' | 'budget' | 'standard' | 'premium' | 'subscription' | 'unknown' | undefined;
  readonly qualityTier?: 'frontier' | 'strong' | 'fast' | 'unknown' | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly inputPerMTok?: number | undefined;
  readonly outputPerMTok?: number | undefined;
  readonly capabilities?: {
    readonly toolCalling?: boolean | undefined;
    readonly reasoning?: boolean | undefined;
    readonly multimodal?: boolean | undefined;
  } | undefined;
  readonly source?: 'live' | 'models.dev' | 'cache' | 'builtin' | 'synthetic' | undefined;
  readonly listedAt?: number | undefined;
  readonly available: boolean;
  readonly pinned?: boolean | undefined;
  readonly recent?: boolean | undefined;
  readonly synthetic?: ModelCatalogSyntheticMeta | undefined;
}

export interface ModelWorkspaceProviderSummary {
  readonly id: string;
  readonly displayName: string;
  readonly available: boolean;
  readonly isSyntheticPool: boolean;
  readonly modelCount: number;
  readonly configuredCount: number;
  readonly tiers: readonly string[];
  readonly sampleModels: readonly string[];
}

export type ModelWorkspaceFlatEntry =
  | { readonly kind: 'provider'; readonly provider: ModelWorkspaceProviderSummary }
  | { readonly kind: 'model'; readonly model: ModelCatalogEntry };

export interface GroupedModelSection {
  readonly title: string;
  readonly models: readonly ModelCatalogEntry[];
}

/**
 * Extract the true bare model name without the GoodVibes provider prefix OR nested
 * aggregator vendor prefixes (e.g. `groq/openai/gpt-oss-120b` -> `gpt-oss-120b`,
 * `openrouter/anthropic/claude-sonnet-4` -> `claude-sonnet-4`).
 */
export function getBareModelName(m: Pick<ModelCatalogEntry, 'id' | 'provider' | 'bareModelName'>): string {
  if (m.bareModelName && m.bareModelName.trim()) return m.bareModelName.trim();
  let s = m.id.trim();
  const prefix = `${m.provider.toLowerCase()}/`;
  if (s.toLowerCase().startsWith(prefix)) s = s.slice(prefix.length);
  if (s.toLowerCase().startsWith('hf:')) s = s.slice(3);
  if (s.includes('/')) {
    const last = s.slice(s.lastIndexOf('/') + 1).trim();
    if (last) s = last;
  }
  const bedrockMatch = /^(?:(?:global|us-gov|us|eu|apac|ap|jp|au|ca)\.)?(?:anthropic|meta|amazon|cohere|mistral|ai21|stability|deepseek|openai|google|qwen)\.(.*)$/i.exec(s);
  if (bedrockMatch?.[1]) s = bedrockMatch[1];
  return s;
}

function matchesCategoryAndAvailability(
  m: ModelCatalogEntry,
  opts: { readonly categoryFilter?: ModelCategoryFilter | undefined; readonly availableOnly?: boolean | undefined },
): boolean {
  const cat = opts.categoryFilter ?? 'all';
  if (opts.availableOnly && !m.available) return false;
  if (cat === 'free' && m.pricingTier !== 'free') return false;
  if (cat === 'subscription' && m.pricingTier !== 'subscription') return false;
  if (cat === 'paid' && (m.pricingTier === 'free' || m.pricingTier === 'subscription' || m.pricingTier === 'unknown')) return false;
  return true;
}

function cleanDisplayModelName(m: ModelCatalogEntry): string {
  const raw = (m.displayName ?? '').replace(/\s*\(Multi-Provider\)\s*$/i, '').trim();
  // Strip any leading "<Vendor>: " prefix that routers like OpenRouter prepend (e.g. "OpenAI: GPT-OSS 120B")
  const colonIdx = raw.indexOf(': ');
  if (colonIdx > 0 && colonIdx < 24) {
    return raw.slice(colonIdx + 2).trim();
  }
  return raw;
}

/** Score a model STRICTLY against its bare model name / display name (never provider or upstream vendor prefix). */
function scoreBareModelMatch(m: ModelCatalogEntry, q: string): number {
  const bare = getBareModelName(m).toLowerCase();
  const disp = cleanDisplayModelName(m).toLowerCase();
  if (bare === q || disp === q) return 100;
  if (bare.startsWith(q)) return 90;
  if (disp.startsWith(q)) return 85;
  if (bare.includes(q)) return 75;
  if (disp.includes(q)) return 65;
  return 0;
}

/** Score a provider STRICTLY against its provider ID and provider display name. */
function scoreProviderMatch(p: ModelWorkspaceProviderSummary, q: string): number {
  const id = p.id.toLowerCase();
  const name = (p.displayName ?? p.id).toLowerCase();
  if (id === q || name === q) return 100;
  if (id.startsWith(q)) return 90;
  if (name.startsWith(q)) return 85;
  if (id.includes(q)) return 75;
  if (name.includes(q)) return 65;
  return 0;
}

export function buildModelWorkspaceProviderSummaries(
  models: readonly ModelCatalogEntry[],
  opts: {
    readonly categoryFilter?: ModelCategoryFilter | undefined;
    readonly availableOnly?: boolean | undefined;
    readonly providerNames?: Readonly<Record<string, string>> | undefined;
  },
): ModelWorkspaceProviderSummary[] {
  const buckets = new Map<string, ModelCatalogEntry[]>();
  for (const m of models) {
    if (!matchesCategoryAndAvailability(m, opts)) continue;
    const list = buckets.get(m.provider) ?? [];
    list.push(m);
    buckets.set(m.provider, list);
  }
  const summaries: ModelWorkspaceProviderSummary[] = [];
  for (const [provId, list] of buckets.entries()) {
    const isSyntheticPool = provId === 'multi';
    const configuredCount = list.filter((m) => m.available).length;
    const tiers = [...new Set(list.map((m) => m.pricingTier).filter((t): t is NonNullable<typeof t> => Boolean(t) && t !== 'unknown'))];
    const displayName = isSyntheticPool
      ? 'Multi-Provider Synthetic'
      : (opts.providerNames?.[provId] ?? list[0]?.providerDisplayName ?? provId);
    summaries.push({
      id: provId,
      displayName,
      available: configuredCount > 0,
      isSyntheticPool,
      modelCount: list.length,
      configuredCount,
      tiers,
      sampleModels: list.slice(0, 4).map((m) => m.id),
    });
  }
  return summaries.sort((a, b) => {
    if (a.isSyntheticPool !== b.isSyntheticPool) return a.isSyntheticPool ? -1 : 1;
    if (a.available !== b.available) return a.available ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Compute the exact ordered list of interactive rows for Model Workspace:
 * - Level 1 (`selectedProvider === null`, empty query): Provider list first (`Multi-Provider Synthetic` + configured + rest).
 * - Level 1 (`selectedProvider === null`, non-empty query): Strictly separated sections:
 *     1. `providers` (matched ONLY by provider ID / displayName)
 *     2. `multi-provider synthetic` (matched ONLY by bare model name)
 *     3. `models` (matched ONLY by bare model name — never provider or router vendor prefix!)
 * - Level 2 (`selectedProvider !== null`): Models inside that provider, filtered strictly by bare model name.
 */
export function resolveModelWorkspaceView(input: {
  readonly models: readonly ModelCatalogEntry[];
  readonly query: string;
  readonly categoryFilter: ModelCategoryFilter;
  readonly availableOnly: boolean;
  readonly groupBy?: ModelGroupBy | undefined;
  readonly selectedProvider?: string | null | undefined;
  readonly providerNames?: Readonly<Record<string, string>> | undefined;
}): {
  readonly mode: 'providers' | 'search' | 'provider-models' | 'grouped';
  readonly providerMatches: readonly ModelWorkspaceProviderSummary[];
  readonly syntheticMatches: readonly ModelCatalogEntry[];
  readonly modelMatches: readonly ModelCatalogEntry[];
  readonly groupedSections?: readonly GroupedModelSection[] | undefined;
  readonly flat: readonly ModelWorkspaceFlatEntry[];
} {
  const q = input.query.trim().toLowerCase();
  const activeProv = input.selectedProvider ?? null;
  const effectiveGroupBy: ModelGroupBy = input.groupBy ?? 'provider';

  if (effectiveGroupBy !== 'provider') {
    const baseModels = activeProv
      ? input.models.filter((m) => m.provider === activeProv)
      : input.models;
    const groupedSections = groupModelCatalog(baseModels, {
      query: input.query,
      categoryFilter: input.categoryFilter,
      availableOnly: input.availableOnly,
      groupBy: effectiveGroupBy,
    });
    const modelMatches = groupedSections.flatMap((sec) => sec.models);
    return {
      mode: 'grouped',
      providerMatches: [],
      syntheticMatches: [],
      modelMatches,
      groupedSections,
      flat: modelMatches.map((model) => ({ kind: 'model' as const, model })),
    };
  }

  if (activeProv) {
    const inProvider = input.models.filter(
      (m) => m.provider === activeProv && matchesCategoryAndAvailability(m, input),
    );
    const matched = q
      ? inProvider
          .map((m) => ({ m, s: scoreBareModelMatch(m, q) }))
          .filter((x) => x.s > 0)
          .sort((a, b) => b.s - a.s || Number(b.m.available) - Number(a.m.available) || a.m.id.localeCompare(b.m.id))
          .map((x) => x.m)
      : [...inProvider].sort(
          (a, b) =>
            Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
            || Number(b.available) - Number(a.available)
            || a.id.localeCompare(b.id),
        );
    return {
      mode: 'provider-models',
      providerMatches: [],
      syntheticMatches: [],
      modelMatches: matched,
      flat: matched.map((model) => ({ kind: 'model' as const, model })),
    };
  }

  const allProviders = buildModelWorkspaceProviderSummaries(input.models, input);

  if (!q) {
    return {
      mode: 'providers',
      providerMatches: allProviders,
      syntheticMatches: [],
      modelMatches: [],
      flat: allProviders.map((provider) => ({ kind: 'provider' as const, provider })),
    };
  }

  // Global strict search: providers keyed ONLY on provider ID/displayName; models keyed ONLY on bare model name!
  const providerMatches = allProviders
    .filter((p) => !p.isSyntheticPool)
    .map((p) => ({ p, s: scoreProviderMatch(p, q) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || Number(b.p.available) - Number(a.p.available) || a.p.id.localeCompare(b.p.id))
    .map((x) => x.p);

  const syntheticMatches = input.models
    .filter((m) => m.provider === 'multi' && matchesCategoryAndAvailability(m, input))
    .map((m) => ({ m, s: scoreBareModelMatch(m, q) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || Number(b.m.available) - Number(a.m.available) || (b.m.synthetic?.backendCount ?? 0) - (a.m.synthetic?.backendCount ?? 0) || a.m.id.localeCompare(b.m.id))
    .map((x) => x.m);

  const modelMatches = input.models
    .filter((m) => m.provider !== 'multi' && matchesCategoryAndAvailability(m, input))
    .map((m) => ({ m, s: scoreBareModelMatch(m, q) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || Number(b.m.available) - Number(a.m.available) || a.m.id.localeCompare(b.m.id))
    .map((x) => x.m);

  const flat: ModelWorkspaceFlatEntry[] = [
    ...providerMatches.map((provider) => ({ kind: 'provider' as const, provider })),
    ...syntheticMatches.map((model) => ({ kind: 'model' as const, model })),
    ...modelMatches.map((model) => ({ kind: 'model' as const, model })),
  ];

  return {
    mode: 'search',
    providerMatches,
    syntheticMatches,
    modelMatches,
    flat,
  };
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
  const filtered = models.filter((m) => {
    if (!matchesCategoryAndAvailability(m, opts)) return false;
    if (q && scoreBareModelMatch(m, q) === 0 && !m.provider.toLowerCase().includes(q)) return false;
    return true;
  });

  const scoreModel = (m: ModelCatalogEntry): number => {
    if (!q) return 0;
    const bareScore = scoreBareModelMatch(m, q);
    if (bareScore > 0) return bareScore;
    const prov = m.provider.toLowerCase();
    if (prov === q) return 70;
    if (prov.startsWith(q)) return 60;
    if (prov.includes(q)) return 50;
    return 10;
  };
  const sortModels = (list: ModelCatalogEntry[]): ModelCatalogEntry[] =>
    q
      ? [...list].sort((a, b) => scoreModel(b) - scoreModel(a) || Number(b.available) - Number(a.available) || a.id.localeCompare(b.id))
      : [...list].sort((a, b) => Number(b.available) - Number(a.available) || a.id.localeCompare(b.id));

  const sections: GroupedModelSection[] = [];
  const pinned = sortModels(filtered.filter((m) => m.pinned));
  const recent = sortModels(filtered.filter((m) => !m.pinned && m.recent));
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
            ? (m.pricingTier === 'unknown' ? undefined : m.pricingTier)
            : (m.qualityTier === 'unknown' ? undefined : m.qualityTier);
    if (!key) {
      uncataloged.push(m);
      continue;
    }
    const list = buckets.get(key) ?? [];
    list.push(m);
    buckets.set(key, list);
  }
  const sortedBuckets = [...buckets.entries()].sort((a, b) => {
    if (groupBy === 'provider') {
      const aReady = a[1].some((m) => m.available) ? 1 : 0;
      const bReady = b[1].some((m) => m.available) ? 1 : 0;
      if (aReady !== bReady) return bReady - aReady;
    }
    return a[0].localeCompare(b[0]);
  });
  for (const [k, list] of sortedBuckets) {
    sections.push({ title: k, models: sortModels(list) });
  }
  if (uncataloged.length > 0) {
    sections.push({ title: 'Not described by the catalog', models: sortModels(uncataloged) });
  }
  return sections;
}

function formatModelAge(ts: number | undefined): string {
  if (!ts) return '';
  const mins = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)}h ago`;
  return `${Math.round(mins / 1440)}d ago`;
}

function formatContextCompact(tokens: number | undefined): string {
  if (!tokens || tokens <= 0) return '';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  return `${Math.round(tokens / 1000)}k`;
}

const LOCAL_MODEL_PROVIDERS: ReadonlySet<string> = new Set(['ollama', 'lm-studio', 'lmstudio', 'llama-cpp', 'vllm', 'sglang', 'local']);

function formatModelCostLine(m: ModelCatalogEntry): string | undefined {
  if (m.pricingTier === 'subscription') return 'subscription';
  if (m.pricingTier === 'free') return LOCAL_MODEL_PROVIDERS.has(m.provider.toLowerCase()) ? 'local (free)' : 'free ($0 / $0)';
  if (m.inputPerMTok !== undefined && m.outputPerMTok !== undefined) {
    return `$${m.inputPerMTok} / $${m.outputPerMTok} per 1M`;
  }
  return undefined;
}

export function buildModelWorkspaceModal(input: {
  readonly models: readonly ModelCatalogEntry[];
  readonly query: string;
  readonly categoryFilter: ModelCategoryFilter;
  readonly availableOnly: boolean;
  readonly groupBy: ModelGroupBy;
  readonly selectedIndex: number;
  readonly selectedProvider?: string | null | undefined;
  readonly providerNames?: Readonly<Record<string, string>> | undefined;
  readonly refreshing?: boolean | undefined;
  readonly statusNotice?: string | undefined;
  readonly fetchedAt?: number | null | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const view = resolveModelWorkspaceView(input);
  const clamped = view.flat.length > 0 ? Math.max(0, Math.min(view.flat.length - 1, input.selectedIndex)) : 0;
  const focused = view.flat[clamped];

  const rows: KitRow[] = [];
  let flatIdx = 0;

  const pushProviderRow = (p: ModelWorkspaceProviderSummary): void => {
    const idx = flatIdx++;
    const topSample = p.sampleModels[0];
    rows.push({
      mark: p.isSyntheticPool ? '★' : p.available ? '●' : '○',
      markFg: p.isSyntheticPool ? tokens.brand : p.available ? tokens.success : tokens.textFaint,
      label: p.displayName !== p.id ? `${p.id}` : p.id,
      desc: p.isSyntheticPool
        ? 'auto-failover across providers'
        : p.displayName !== p.id
          ? p.displayName
          : topSample,
      right: p.isSyntheticPool
        ? `${p.modelCount} ${p.modelCount === 1 ? 'pool' : 'pools'}`
        : `${p.modelCount} ${p.modelCount === 1 ? 'model' : 'models'}`,
      rightFg: p.isSyntheticPool ? tokens.brand : p.available ? tokens.success : tokens.textFaint,
      muted: !p.available && !p.isSyntheticPool,
      selected: idx === clamped,
      hitId: `model:${idx}`,
    });
  };

  const pushModelRow = (m: ModelCatalogEntry, showProviderTag: boolean): void => {
    const idx = flatIdx++;
    const ctxStr = formatContextCompact(m.contextWindow);
    const tierTag = m.pricingTier && m.pricingTier !== 'unknown' ? m.pricingTier : '';
    const isSynth = Boolean(m.synthetic);
    const synthTag = m.synthetic
      ? `${m.synthetic.configuredBackendCount}/${m.synthetic.backendCount} prov`
      : '';
    const bare = getBareModelName(m);
    rows.push({
      mark: isSynth ? '★' : m.available ? '●' : '○',
      markFg: isSynth ? (m.available ? tokens.brand : tokens.warning) : m.available ? tokens.success : tokens.textFaint,
      label: showProviderTag ? (isSynth ? m.id : m.id) : (bare || m.id),
      desc: showProviderTag && !isSynth ? undefined : (isSynth ? `${m.synthetic!.backends.slice(0, 3).map((b) => b.provider).join(' · ')}` : undefined),
      right: isSynth
        ? [synthTag, tierTag, ctxStr].filter(Boolean).join(' · ')
        : [tierTag, ctxStr].filter(Boolean).join(' · '),
      rightFg: m.pricingTier === 'free' ? tokens.success : isSynth ? tokens.brand : undefined,
      muted: !m.available,
      selected: idx === clamped,
      hitId: `model:${idx}`,
    });
  };

  if (view.mode === 'grouped' && view.groupedSections) {
    for (const sec of view.groupedSections) {
      rows.push({ header: sec.title.toLowerCase(), headerRight: `${sec.models.length}` });
      for (const m of sec.models) pushModelRow(m, !input.selectedProvider);
    }
  } else if (view.mode === 'providers') {
    const readyProvs = view.providerMatches.filter((p) => p.isSyntheticPool || p.available);
    const otherProvs = view.providerMatches.filter((p) => !p.isSyntheticPool && !p.available);
    if (readyProvs.length > 0) {
      rows.push({ header: 'configured & synthetic', headerRight: `${readyProvs.length}` });
      for (const p of readyProvs) pushProviderRow(p);
    }
    if (otherProvs.length > 0) {
      rows.push({ header: 'other providers', headerRight: `${otherProvs.length}` });
      for (const p of otherProvs) pushProviderRow(p);
    }
  } else if (view.mode === 'search') {
    if (view.providerMatches.length > 0) {
      rows.push({ header: 'providers', headerRight: `${view.providerMatches.length}` });
      for (const p of view.providerMatches) pushProviderRow(p);
    }
    if (view.providerMatches.length > 0 && (view.syntheticMatches.length > 0 || view.modelMatches.length > 0)) {
      rows.push({ label: '────────────────────────────────────────', muted: true });
    }
    if (view.syntheticMatches.length > 0) {
      rows.push({ header: 'multi-provider synthetic', headerRight: `${view.syntheticMatches.length}` });
      for (const m of view.syntheticMatches) pushModelRow(m, true);
    }
    if (view.modelMatches.length > 0) {
      rows.push({ header: 'models', headerRight: `${view.modelMatches.length}` });
      for (const m of view.modelMatches) pushModelRow(m, true);
    }
  } else {
    const provLabel = input.selectedProvider === 'multi'
      ? 'Multi-Provider Synthetic'
      : (input.providerNames?.[input.selectedProvider ?? ''] ?? input.selectedProvider ?? 'Models');
    rows.push({ header: provLabel.toLowerCase(), headerRight: `${view.modelMatches.length}` });
    for (const m of view.modelMatches) pushModelRow(m, false);
  }

  if (rows.length === 0) {
    rows.push({
      label: input.refreshing
        ? 'Refreshing live model catalog…'
        : input.query.trim()
          ? `No providers or models matching "${input.query.trim()}".`
          : 'No providers or models match the active filter.',
      muted: true,
    });
  }

  const activeProviderDisplay = input.selectedProvider
    ? (input.selectedProvider === 'multi'
        ? 'Multi-Provider Synthetic'
        : (input.providerNames?.[input.selectedProvider] ?? input.selectedProvider))
    : undefined;

  const title = activeProviderDisplay ? `Model Workspace › ${activeProviderDisplay}` : 'Model Workspace';
  const countBadge =
    view.mode === 'grouped'
      ? `${view.groupedSections?.length ?? 0} groups · ${view.modelMatches.length} models`
      : view.mode === 'providers'
        ? `${view.providerMatches.length} providers · ${input.models.length.toLocaleString()} models`
        : view.mode === 'search'
          ? `${view.providerMatches.length} prov · ${view.syntheticMatches.length + view.modelMatches.length} models`
          : `${view.modelMatches.length} models`;

  const hints: KitHint[] = input.selectedProvider
    ? [['↑↓', 'move'], ['⏎', 'use'], ['esc', 'back'], ['ctrl+r', 'refresh'], ['ctrl+p', 'auth']]
    : focused?.kind === 'provider'
      ? [['↑↓', 'move'], ['⏎', 'open provider'], ['ctrl+r', 'refresh'], ['ctrl+p', 'auth'], ['esc', 'close']]
      : [['↑↓', 'move'], ['⏎', 'use model'], ['ctrl+r', 'refresh'], ['ctrl+p', 'auth'], ['esc', 'close']];

  const frame = beginModal(input.cols, input.rows, {
    title,
    sub: `${input.refreshing ? 'refreshing live… · ' : ''}group: ${input.groupBy} · ${input.categoryFilter}${input.availableOnly ? ' · ready' : ''}`,
    hints,
    height: fitModalHeight(input.rows, Math.max(22, Math.min(28, input.models.length + 10))),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const searchPlaceholder = input.selectedProvider
    ? `Search ${activeProviderDisplay} models`
    : 'Search providers or models by name';
  searchRow(frame, frame.top, input.query, searchPlaceholder, countBadge);

  const cats: readonly ModelCategoryFilter[] = ['all', 'free', 'paid', 'subscription'];
  if (frame.top + 2 <= frame.bottom) {
    drawTabs(
      frame.canvas,
      frame.l,
      frame.top + 2,
      [
        ...(input.selectedProvider ? [{ id: 'back', label: '‹ providers', active: false }] : []),
        ...cats.map((c) => ({ id: `cat:${c}`, label: c, active: c === input.categoryFilter })),
        { id: 'avail', label: input.availableOnly ? '● ready only' : '○ all providers', active: input.availableOnly },
        { id: 'group', label: `group: ${input.groupBy}`, active: input.groupBy !== 'provider' },
        { id: 'refresh', label: input.refreshing ? '⟳ refreshing' : '↻ refresh', active: Boolean(input.refreshing) },
      ],
      frame.r,
    );
  }

  const bodyTop = frame.top + 4;
  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (bodyTop <= frame.bottom && twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.54);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(0, frame.bottom - bodyTop + 1));

    const lines: InsetLine[] = [
      ...(input.statusNotice
        ? [{ text: input.statusNotice, style: { fg: input.refreshing ? tokens.brand : tokens.success, bold: true } }, { text: '' }]
        : []),
    ];

    if (focused?.kind === 'provider') {
      const prov = focused.provider;
      lines.push(
        { text: prov.displayName, style: { fg: tokens.text, bold: true } },
        { text: prov.isSyntheticPool ? 'Automatic multi-provider failover' : prov.id, style: { fg: tokens.brand } },
        { text: '' },
        {
          text: prov.isSyntheticPool
            ? `Ready pools: ${prov.configuredCount} of ${prov.modelCount} (requires ≥2 configured backends)`
            : `Status: ${prov.available ? '● ready' : '○ not configured'}`,
          style: { fg: prov.available ? tokens.success : tokens.warning },
        },
        { text: `Catalog: ${prov.modelCount} ${prov.isSyntheticPool ? (prov.modelCount === 1 ? 'synthetic pool' : 'synthetic pools') : (prov.modelCount === 1 ? 'model' : 'models')}${prov.tiers.length > 0 ? ` (${prov.tiers.join(', ')})` : ''}`, style: { fg: tokens.textMuted } },
      );
      if (prov.sampleModels.length > 0) {
        lines.push({ text: '' }, { text: 'Featured:', style: { fg: tokens.textMuted } });
        for (const sm of prov.sampleModels.slice(0, 4)) {
          lines.push({ text: `  ${sm}`, style: { fg: tokens.textFaint } });
        }
      }
      lines.push(
        { text: '' },
        {
          text: prov.isSyntheticPool
            ? 'Press Enter to browse multi-provider synthetic failover models.'
            : prov.available
              ? `Press Enter to browse ${prov.displayName} models.`
              : `Press Enter to browse models, or Ctrl+P to configure "${prov.id}".`,
          style: { fg: tokens.brand },
        },
      );
      insetLines(frame.canvas, p, p.l, p.top, lines);
    } else if (focused?.kind === 'model') {
      const fm = focused.model;
      const costLine = formatModelCostLine(fm);
      const capWords = fm.capabilities
        ? [
            fm.capabilities.toolCalling ? 'tools' : '',
            fm.capabilities.reasoning ? 'reasoning' : '',
            fm.capabilities.multimodal ? 'vision' : '',
          ].filter(Boolean)
        : [];
      const ctxPct = fm.contextWindow
        ? Math.max(0.05, Math.min(1, Math.log10(Math.max(4_000, fm.contextWindow) / 4_000) / Math.log10(2_000_000 / 4_000)))
        : 0;
      const sourceLabel = fm.source === 'synthetic'
        ? 'goodvibes multi-provider failover'
        : fm.source === 'live'
          ? 'live provider /models'
          : fm.source === 'models.dev'
            ? 'models.dev catalog'
            : fm.source === 'cache'
              ? 'cached provider list'
              : 'built-in default';
      const ageSuffix = formatModelAge(fm.listedAt ?? input.fetchedAt ?? undefined);
      lines.push(
        { text: fm.displayName && fm.displayName !== fm.id ? fm.displayName : fm.id, style: { fg: tokens.text, bold: true } },
        { text: fm.id, style: { fg: tokens.brand } },
        { text: '' },
        {
          text: fm.synthetic
            ? `Pool: ${fm.synthetic.configuredBackendCount}/${fm.synthetic.backendCount} providers ready (${fm.pricingTier ?? 'same-tier'} failover)`
            : `Status: ${fm.available ? '● ready' : '○ not configured'}`,
          style: { fg: fm.available ? tokens.success : tokens.warning },
        },
        ...(fm.contextWindow
          ? [{ text: `Context: ${fm.contextWindow.toLocaleString()} tok${fm.maxOutputTokens ? ` · ${formatContextCompact(fm.maxOutputTokens)} out` : ''}`, style: { fg: tokens.textMuted } }]
          : []),
        ...(costLine ? [{ text: `Cost: ${costLine}`, style: { fg: fm.pricingTier === 'free' ? tokens.success : tokens.textMuted } }] : []),
        ...(capWords.length > 0 ? [{ text: `Caps: ${capWords.join(' · ')}`, style: { fg: tokens.textMuted } }] : []),
        ...(fm.synthetic
          ? [{
              text: `Backends: ${fm.synthetic.backends.slice(0, 5).map((b) => `${b.available ? '●' : '○'}${b.provider}`).join(' ')}${fm.synthetic.backends.length > 5 ? ` +${fm.synthetic.backends.length - 5}` : ''}`,
              style: { fg: tokens.textMuted },
            }]
          : []),
        { text: `Source: ${sourceLabel}${ageSuffix ? ` (${ageSuffix})` : ''}`, style: { fg: tokens.textFaint } },
        ...(!fm.available && !fm.synthetic
          ? [
              { text: '' },
              { text: `Press Ctrl+P to configure "${fm.provider}" in Providers & Auth.`, style: { fg: tokens.brand } },
            ]
          : []),
      );
      const nextY = insetLines(frame.canvas, p, p.l, p.top, lines);
      if (fm.contextWindow && nextY <= p.bottom - 1 && p.r - p.l >= 20) {
        const meterW = Math.min(16, p.r - p.l - 10);
        drawMeter(frame.canvas, p.l, nextY + 1, meterW, ctxPct, { gradient: true });
        frame.canvas.put(p.l + meterW + 2, nextY + 1, formatContextCompact(fm.contextWindow), { fg: tokens.textMuted });
      }
    } else {
      lines.push({ text: 'Choose a provider or type a model/provider name to search.', style: { fg: tokens.textFaint } });
      insetLines(frame.canvas, p, p.l, p.top, lines);
    }
  } else {
    let curTop = bodyTop;
    const innerW = Math.max(1, frame.r - frame.l + 1);
    if (input.statusNotice && curTop <= frame.bottom) {
      frame.canvas.put(frame.l, curTop, clipText(input.statusNotice, innerW), { fg: tokens.warning, bold: true });
      curTop += 1;
    }
    const res = drawList(frame.canvas, { rows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 7. Two-Column Onboarding Wizard (`/setup`)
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
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const topicIdx = Math.max(0, ONBOARDING_TOPICS.indexOf(input.topic));
  const clamped = input.fields.length > 0 ? Math.max(0, Math.min(input.fields.length - 1, input.selectedIndex)) : 0;
  const focused = input.fields[clamped];

  // Lock height across all 11 onboarding topics so Left/Right topic navigation never jumps the modal
  const frame = beginModal(input.cols, input.rows, {
    title: 'GoodVibes Onboarding & Setup',
    crumbs: [input.topic],
    sub: `${topicIdx + 1}/${ONBOARDING_TOPICS.length}`,
    hints: [['↑↓', 'field'], ['←→', 'topic'], ['⏎', 'edit'], ['ctrl+s', 'save'], ['esc', 'close']],
    height: fitModalHeight(input.rows, Math.max(ONBOARDING_TOPICS.length + 3, 14)),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const fieldRows: KitRow[] = input.fields.map((f, idx) => {
    let displayVal: string;
    if (f.kind === 'checklist' || f.kind === 'acknowledgement') displayVal = f.value ? '● on' : '○ off';
    else if (f.kind === 'radio') displayVal = f.value ? '◉' : '○';
    else if (f.kind === 'action') displayVal = '▶';
    else if (f.kind === 'masked') displayVal = f.value ? '••••••••' : '(unset)';
    else displayVal = sanitizeModalInput(String(f.value || '(unset)'));
    return {
      mark: f.dirty ? '◇' : undefined,
      markFg: tokens.warning,
      label: f.label,
      right: displayVal,
      selected: idx === clamped,
      hitId: `setup-field:${idx}`,
    };
  });

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const railW = 22;
    const railX1 = frame.l + railW - 1;
    const topicRows: KitRow[] = ONBOARDING_TOPICS.map((t, idx) => ({
      label: t,
      current: idx === topicIdx,
      mark: idx === topicIdx ? '▸' : undefined,
      markFg: tokens.brand,
      hitId: `setup-topic:${idx}`,
    }));
    drawList(frame.canvas, { rows: topicRows, top: frame.top, bottom: frame.bottom, x0: frame.l, x1: railX1 });

    const rightX0 = railX1 + 4;
    const rightW = Math.max(20, frame.r - rightX0 + 1);
    const maxListBottom = Math.max(frame.top, frame.bottom - (focused ? (focused.validationError ? 6 : 5) : 0));
    const res = drawList(frame.canvas, { rows: fieldRows, top: frame.top, bottom: maxListBottom, x0: rightX0, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
    if (focused) {
      const cardTop = Math.min(maxListBottom + 1, frame.top + Math.max(1, res.rendered) + 1);
      const cardH = Math.max(4, frame.bottom - cardTop + 1);
      if (cardTop + 3 <= frame.bottom) {
        const p = inset(frame.canvas, rightX0 - 1, cardTop, Math.min(rightW + 1, frame.r - (rightX0 - 1) + 1), cardH);
        insetLines(frame.canvas, p, p.l, p.top, [
          ...(focused.validationError ? [{ text: `Error: ${focused.validationError}`, style: { fg: tokens.error, bold: true } }] : []),
          { text: focused.label, style: { fg: tokens.text, bold: true } },
          { text: focused.description, style: { fg: tokens.textMuted } },
        ]);
      }
    }
  } else {
    const footerReserve = focused ? (focused.validationError ? 5 : 4) : 0;
    const narrowListBottom = Math.max(frame.top, frame.bottom - footerReserve);
    const res = drawList(frame.canvas, { rows: fieldRows, top: frame.top, bottom: narrowListBottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
    if (focused) {
      const cardTop = Math.min(narrowListBottom + 1, frame.top + Math.max(1, res.rendered) + 1);
      const cardH = frame.bottom - cardTop + 1;
      if (cardH >= 3) {
        const p = inset(frame.canvas, frame.l, cardTop, Math.max(1, frame.r - frame.l + 1), cardH);
        insetLines(frame.canvas, p, p.l, p.top, [
          ...(focused.validationError ? [{ text: `Error: ${focused.validationError}`, style: { fg: tokens.error, bold: true } }] : []),
          { text: focused.label, style: { fg: tokens.text, bold: true } },
          { text: focused.description, style: { fg: tokens.textMuted } },
        ]);
      } else if (focused.validationError && frame.bottom >= frame.top) {
        frame.canvas.put(frame.l, frame.bottom, clipText(`Error: ${focused.validationError}`, Math.max(1, frame.r - frame.l + 1)), { fg: tokens.error, bold: true });
      }
    }
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 8. Two-Column Interactive Settings Screen (`/settings`)
//    Content-fitted layout with live in-pane visual widgets & zero empty voids
// ---------------------------------------------------------------------------

export const SETTINGS_TOPICS = [
  'Autonomy',
  'Models',
  'Appearance',
  'Context',
  'Workspace',
  'Extensions',
  'Automation',
  'System',
] as const;

export type SettingsTopic = (typeof SETTINGS_TOPICS)[number];

export type SettingsEntryKind = 'toggle' | 'cycle' | 'action' | 'info';

export interface SettingsModalEntry {
  readonly id: string;
  readonly category: string;
  readonly label: string;
  readonly description: string;
  readonly kind: SettingsEntryKind;
  readonly value: string;
  readonly settingKey?: string | undefined;
  readonly choices?: readonly string[] | undefined;
}

export interface SettingsLiveContext {
  readonly autonomyLevel?: AutonomyLevel | undefined;
  readonly fallbackActive?: boolean | undefined;
  readonly decisionModelAvailable?: boolean | undefined;
  readonly spinnerTick?: number | undefined;
  readonly providers?: ReadonlyArray<{ readonly id: string; readonly configured: boolean }> | undefined;
  readonly activeTheme?: TuiThemePalette | undefined;
  readonly contextUsedTokens?: number | undefined;
  readonly contextWindow?: number | undefined;
  readonly gitBranch?: string | undefined;
  readonly gitDirty?: boolean | undefined;
  readonly sessionCount?: number | undefined;
  readonly mcpServerCount?: number | undefined;
  readonly modulesEnabled?: number | undefined;
  readonly modulesTotal?: number | undefined;
  readonly version?: string | undefined;
  readonly connectionLabel?: string | undefined;
}

export function filterSettingsEntries(
  items: readonly SettingsModalEntry[],
  query: string,
  topic?: string | undefined,
): SettingsModalEntry[] {
  const q = query.trim().toLowerCase();
  if (q) {
    const score = (item: SettingsModalEntry): number => {
      const lbl = item.label.toLowerCase();
      const key = (item.settingKey ?? '').toLowerCase();
      const cat = item.category.toLowerCase();
      const val = item.value.toLowerCase();
      const desc = item.description.toLowerCase();
      if (lbl === q || key === q) return 100;
      if (lbl.startsWith(q)) return 90;
      if (lbl.includes(q)) return 80;
      if (key.includes(q)) return 70;
      if (cat.startsWith(q)) return 65;
      if (cat.includes(q)) return 55;
      if (val.includes(q)) return 45;
      if (desc.includes(q)) return 30;
      return 0;
    };
    return items
      .map((item) => ({ item, s: score(item) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.item);
  }
  if (topic) {
    const byTopic = items.filter((item) => item.category.toLowerCase() === topic.toLowerCase());
    if (byTopic.length > 0) return byTopic;
  }
  return [...items];
}

export function isSettingsSidebarVisible(cols: number, topicCount: number, searching: boolean): boolean {
  if (searching || cols < NARROW_MODAL_BREAKPOINT || topicCount <= 1) return false;
  const layout = computeModalFrameLayout(cols, 40, { center: true });
  return layout.innerWidth >= 72;
}

export function buildSettingsModal(input: {
  readonly entries: readonly SettingsModalEntry[];
  readonly query: string;
  readonly selectedIndex: number;
  readonly topicIndex?: number | undefined;
  readonly focusRegion?: 'topics' | 'rows' | undefined;
  readonly statusNotice?: string | undefined;
  readonly liveContext?: SettingsLiveContext | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const searching = input.query.trim().length > 0;
  const focusRegion = searching ? 'rows' : (input.focusRegion ?? 'rows');

  // Derive active topics from entries while preserving SETTINGS_TOPICS order
  const presentCats = new Set(input.entries.map((e) => e.category));
  const topics = SETTINGS_TOPICS.filter((t) => presentCats.has(t));
  for (const cat of presentCats) {
    if (!topics.includes(cat as SettingsTopic)) {
      (topics as string[]).push(cat);
    }
  }
  const safeTopicIdx = topics.length > 0 ? Math.max(0, Math.min(topics.length - 1, input.topicIndex ?? 0)) : 0;
  const activeTopic = topics[safeTopicIdx];
  const filtered = filterSettingsEntries(input.entries, input.query, searching ? undefined : activeTopic);
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];

  // Compute fixed max height across ALL topics & entries so navigating topics, rows, or search NEVER jumps the modal!
  const countByTopic = new Map<string, number>();
  for (const e of input.entries) {
    countByTopic.set(e.category, (countByTopic.get(e.category) ?? 0) + 1);
  }
  const maxTopicRows = Math.max(1, ...countByTopic.values());
  const hasTallWidget = input.entries.some((e) =>
    e.id === 'cycle:autonomy' || e.id === 'cycle:theme' || e.id === 'cycle:compact' || e.id === 'open:context',
  );
  const stableBody = Math.max(
    topics.length + 4,
    Math.min(19, maxTopicRows + (hasTallWidget ? 9 : 6) + 3),
  );
  const needsTallCard = !searching && (
    focused?.id === 'cycle:autonomy'
    || focused?.id === 'cycle:theme'
    || focused?.id === 'cycle:compact'
    || focused?.id === 'open:context'
  );
  const showSidebarHint = isSettingsSidebarVisible(input.cols, topics.length, searching);
  const frame = beginModal(input.cols, input.rows, {
    title: 'Settings',
    crumbs: searching ? ['Search'] : activeTopic ? [activeTopic] : undefined,
    hints: searching
      ? [['↑↓', 'move'], ['⏎', 'change'], ['←→', 'cycle'], ['esc', 'clear']]
      : [['tab', showSidebarHint ? 'pane' : 'topic'], ['↑↓', 'move'], ['⏎/space', 'change'], ['←→', 'cycle'], ['esc', 'close']],
    height: fitModalHeight(input.rows, stableBody),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const countLabel = searching
    ? `${filtered.length} result${filtered.length === 1 ? '' : 's'}`
    : `${input.entries.length} settings`;
  searchRow(frame, frame.top, input.query, 'Search settings by name, key or what they do', countLabel);

  const live = input.liveContext;
  const showSidebar = !searching && !frame.canvas.compact && topics.length > 1 && (frame.r - frame.l + 1) >= 72;
  const effectiveFocusRegion = showSidebar ? focusRegion : 'rows';
  const bodyTop = frame.top + 2;
  const rowItems: KitRow[] = filtered.length === 0
    ? [{ label: 'No settings match this query.', muted: true }]
    : filtered.map((entry, idx) => {
        const isOn = entry.value === 'on' || entry.value === 'enabled';
        const isOff = entry.value === 'off' || entry.value === 'disabled';
        const rightFg = isOn
          ? tokens.success
          : isOff
            ? tokens.textFaint
            : entry.kind === 'action'
              ? tokens.brand
              : entry.kind === 'info'
                ? tokens.textMuted
                : tokens.accent;
        const rightDisplay = entry.kind === 'toggle'
          ? (isOn ? '● on' : '○ off')
          : entry.kind === 'cycle'
            ? `◀ ${entry.value} ▶`
            : entry.kind === 'action'
              ? `▶ ${entry.value}`
              : entry.value;
        return {
          label: entry.label,
          desc: searching ? `[${entry.category}]` : undefined,
          right: rightDisplay,
          rightFg,
          selected: effectiveFocusRegion === 'rows' && idx === clamped,
          current: effectiveFocusRegion === 'topics' && idx === clamped,
          hitId: `setting:${entry.id}`,
        };
      });

  if (showSidebar) {
    const railW = 18;
    const railX1 = frame.l + railW - 1;
    const topicRows: KitRow[] = topics.map((t, idx) => ({
      label: t,
      selected: focusRegion === 'topics' && idx === safeTopicIdx,
      current: focusRegion === 'rows' && idx === safeTopicIdx,
      mark: idx === safeTopicIdx ? '▸' : undefined,
      markFg: tokens.brand,
      hitId: `topic:${idx}`,
    }));
    drawList(frame.canvas, { rows: topicRows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: railX1 });

    // Draw rows directly on the clean modal surface, then tuck the elevated detail/live widget card RIGHT beneath!
    const rightX0 = railX1 + 4;
    const rightW = Math.max(24, frame.r - rightX0 + 1);
    const totalRightH = Math.max(4, frame.bottom - bodyTop + 1);
    const minCardH = needsTallCard ? 7 : 5;
    const maxListRows = Math.max(1, totalRightH - minCardH - 1);
    const listBottom = Math.min(frame.bottom, bodyTop + Math.min(rowItems.length, maxListRows) - 1);
    const res = drawList(frame.canvas, { rows: rowItems, top: bodyTop, bottom: listBottom, x0: rightX0, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);

    const cardTop = listBottom + 2;
    const availCardH = frame.bottom - cardTop + 1;
    if (availCardH >= 3) {
      const cardX = rightX0 - 1;
      const cardW = Math.min(rightW + 1, frame.r - cardX + 1);
      if (focused?.id === 'cycle:theme' && live?.activeTheme && availCardH >= 6) {
        // Live mini-TUI preview card in the active theme's OWN colors (ONLY when Terminal Theme is focused!)
        const pt = getThemeTokens(live.activeTheme);
        const p = inset(frame.canvas, cardX, cardTop, cardW, Math.min(availCardH, 8), pt.backgroundPanel);
        let y = p.top;
        frame.canvas.gradFg(p.l, y, 'GoodVibes', pt.brand, pt.brandEnd, { bold: true, bg: pt.backgroundPanel });
        frame.canvas.put(p.l + 11, y, live.activeTheme.name, { fg: pt.textMuted, bg: pt.backgroundPanel });
        y += 1;
        if (y <= p.bottom) {
          const cardInner = Math.max(8, p.r - p.l);
          frame.canvas.fill(p.l + 1, y, cardInner, 1, pt.backgroundElement);
          frame.canvas.put(p.l, y, '┃', { fg: pt.secondary, bg: pt.backgroundPanel });
          frame.canvas.put(p.l + 3, y, clipText('Audit src/rate-limit.ts', cardInner - 3), { fg: pt.text, bg: pt.backgroundElement });
          y += 1;
        }
        if (y <= p.bottom) {
          frame.canvas.put(p.l, y, '✓', { fg: pt.success, bg: pt.backgroundPanel });
          frame.canvas.put(p.l + 2, y, clipText('const limit = 100;', p.r - p.l - 2), { fg: pt.primary, bg: pt.backgroundPanel });
          y += 1;
        }
        if (y <= p.bottom) {
          let sx = p.l;
          for (const [hex, name] of [
            [pt.brand, 'brand'], [pt.accent, 'accent'], [pt.success, 'ok'], [pt.warning, 'warn'], [pt.error, 'err'],
          ] as const) {
            if (sx + name.length + 4 > p.r) break;
            sx = frame.canvas.put(sx, y, '●', { fg: hex, bg: pt.backgroundPanel });
            sx = frame.canvas.put(sx + 1, y, name, { fg: pt.textFaint, bg: pt.backgroundPanel }) + 2;
          }
          y += 1;
        }
        if (input.statusNotice && y <= p.bottom) {
          frame.canvas.put(p.l, y, clipText(`✓ ${sanitizeModalInput(input.statusNotice)}`, p.r - p.l + 1), { fg: pt.success, bold: true, bg: pt.backgroundPanel });
        }
      } else {
        const p = inset(frame.canvas, cardX, cardTop, cardW, Math.min(availCardH, 9));
        let y = p.top;
        if (input.statusNotice && y <= p.bottom) {
          frame.canvas.put(p.l, y, clipText(`✓ ${sanitizeModalInput(input.statusNotice)}`, p.r - p.l + 1), { fg: tokens.success, bold: true, bg: p.bg });
          y += 1;
        }
        let showedWidget = false;
        if (focused?.id === 'cycle:autonomy' && live?.autonomyLevel && y + 2 <= p.bottom) {
          showedWidget = true;
          const idx = Math.max(0, AUTONOMY_LEVEL_SPECS.findIndex((s) => s.level === live.autonomyLevel));
          const used = drawAutonomyBar(frame.canvas, p.l, y, p.r - p.l + 1, idx, live.spinnerTick ?? 0, tokens, p.bg, true);
          y += used + 1;
          if (y <= p.bottom && (live.fallbackActive || typeof live.decisionModelAvailable === 'boolean')) {
            const posture = live.fallbackActive
              ? '⚠ Decision model unavailable — falling back to low (HITL)'
              : live.decisionModelAvailable === true
                ? '● System One decision model ready for medium & high'
                : '○ System One not configured yet (medium/high fall back to low)';
            frame.canvas.put(p.l, y, clipText(posture, p.r - p.l + 1), {
              fg: live.fallbackActive ? tokens.warning : live.decisionModelAvailable === true ? tokens.success : tokens.textFaint,
              bg: p.bg,
            });
            y += 1;
          }
        } else if ((focused?.id === 'cycle:compact' || focused?.id === 'open:context') && typeof live?.contextWindow === 'number' && y + 1 <= p.bottom) {
          showedWidget = true;
          const usedTok = live.contextUsedTokens ?? 0;
          const frac = live.contextWindow > 0 ? usedTok / live.contextWindow : 0;
          const mw = Math.min(24, Math.max(10, Math.floor((p.r - p.l + 1) * 0.4)));
          drawMeter(frame.canvas, p.l, y, mw, frac, { fillColor: frac >= 0.8 ? tokens.warning : tokens.brand, gradient: frac < 0.8 });
          frame.canvas.put(
            p.l + mw + 2,
            y,
            clipText(`${usedTok.toLocaleString()} / ${live.contextWindow.toLocaleString()} tok (${Math.round(frac * 100)}%)`, Math.max(1, p.r - (p.l + mw + 2) + 1)),
            { fg: tokens.text, bold: true, bg: p.bg },
          );
          y += 2;
        } else if ((focused?.id === 'open:model' || focused?.id === 'cycle:authProvider') && live?.providers && live.providers.length > 0 && y <= p.bottom) {
          showedWidget = true;
          let px = p.l;
          px = frame.canvas.put(px, y, 'Providers:', { fg: tokens.textFaint, bg: p.bg }) + 2;
          for (const pr of live.providers.slice(0, 5)) {
            if (px + pr.id.length + 4 > p.r) break;
            px = frame.canvas.put(px, y, pr.configured ? '●' : '○', { fg: pr.configured ? tokens.success : tokens.textFaint, bg: p.bg });
            px = frame.canvas.put(px + 1, y, pr.id, { fg: pr.configured ? tokens.text : tokens.textFaint, bg: p.bg }) + 2;
          }
          y += 2;
        } else if (focused?.id === 'open:changes' && live && y <= p.bottom) {
          showedWidget = true;
          const summary = live.gitBranch
            ? `branch ${live.gitBranch}${live.gitDirty ? ' (modified)' : ' (clean)'}`
            : 'no git repository detected';
          frame.canvas.put(p.l, y, clipText(summary, p.r - p.l + 1), { fg: tokens.brand, bg: p.bg });
          y += 2;
        } else if (focused?.id === 'open:sessions' && typeof live?.sessionCount === 'number' && y <= p.bottom) {
          showedWidget = true;
          frame.canvas.put(p.l, y, `${live.sessionCount} active session${live.sessionCount === 1 ? '' : 's'} in daemon`, { fg: tokens.brand, bg: p.bg });
          y += 2;
        } else if (focused?.id === 'open:mcp' && live && y <= p.bottom) {
          showedWidget = true;
          frame.canvas.put(p.l, y, `Configured MCP servers: ${live.mcpServerCount ?? 0}`, { fg: tokens.brand, bg: p.bg });
          y += 2;
        } else if (focused?.id === 'open:modules' && live && y <= p.bottom) {
          showedWidget = true;
          frame.canvas.put(p.l, y, `Opt-in modules: ${live.modulesEnabled ?? 0}/${live.modulesTotal ?? 0} enabled`, { fg: tokens.brand, bg: p.bg });
          y += 2;
        } else if (focused?.id === 'open:setup' && live && y <= p.bottom) {
          const summary = [live.version ? `GoodVibes ${live.version}` : '', live.connectionLabel ?? ''].filter(Boolean).join(' · ');
          if (summary) {
            showedWidget = true;
            frame.canvas.put(p.l, y, clipText(summary, p.r - p.l + 1), { fg: tokens.brand, bg: p.bg });
            y += 2;
          }
        }
        if (focused && y <= p.bottom) {
          const focusedDesc = focused.id === 'cycle:autonomy' && live?.autonomyLevel
            ? (AUTONOMY_LEVEL_SPECS.find((s) => s.level === live.autonomyLevel)?.description ?? focused.description)
            : focused.description;
          insetLines(frame.canvas, p, p.l, y, [
            ...(!showedWidget && !input.statusNotice ? [{ text: focused.label, style: { fg: tokens.text, bold: true } }] : []),
            { text: focusedDesc, style: { fg: tokens.textMuted } },
            ...(focused.settingKey ? [{ text: `Key: ${focused.settingKey} · Current: ${focused.value}`, style: { fg: tokens.textFaint } }] : []),
          ]);
        }
      }
    }
  } else {
    let listTop = bodyTop;
    if (!searching && topics.length > 1 && bodyTop <= frame.bottom) {
      const availW = Math.max(10, frame.r - frame.l + 1);
      // Compute a sliding tab window that ALWAYS includes `safeTopicIdx` within the compact width
      let startIdx = 0;
      const tabWidth = (label: string): number => getDisplayWidth(` ${label} `) + 1;
      let spanToActive = 0;
      for (let i = safeTopicIdx; i >= 0; i -= 1) {
        const w = tabWidth(topics[i]!);
        if (i < safeTopicIdx && spanToActive + w > availW) {
          startIdx = i + 1;
          break;
        }
        spanToActive += w;
        startIdx = i;
      }
      const visibleTabs = topics.slice(startIdx).map((t, offset) => {
        const idx = startIdx + offset;
        return {
          id: `topic:${idx}`,
          label: t,
          active: idx === safeTopicIdx,
        };
      });
      drawTabs(frame.canvas, frame.l, bodyTop, visibleTabs, frame.r);
      listTop = Math.min(frame.bottom, bodyTop + 2);
    }
    const docH = focused || input.statusNotice ? 4 : 0;
    const listBottom = Math.max(listTop, frame.bottom - (docH > 0 ? docH + 1 : 0));
    const res = drawList(frame.canvas, { rows: rowItems, top: listTop, bottom: listBottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
    const cardTop = Math.min(listBottom + 1, listTop + Math.max(1, res.rendered) + 1);
    if ((focused || input.statusNotice) && cardTop + 2 <= frame.bottom) {
      const p = inset(frame.canvas, frame.l, cardTop, frame.r - frame.l + 1, Math.min(4, frame.bottom - cardTop + 1));
      insetLines(frame.canvas, p, p.l, p.top, [
        ...(input.statusNotice ? [{ text: `✓ ${sanitizeModalInput(input.statusNotice)}`, style: { fg: tokens.success, bold: true } }] : []),
        ...(focused ? [{ text: focused.description, style: { fg: tokens.textMuted } }] : []),
      ]);
    }
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 9. Compact Centered Two-Column Autonomy Slider Modal (`/autonomy`)
// ---------------------------------------------------------------------------

export function buildAutonomyModal(input: {
  readonly currentLevel: AutonomyLevel;
  readonly selectedIndex: number;
  readonly confirmingYolo?: boolean | undefined;
  readonly decisionModelAvailable?: boolean | undefined;
  readonly fallbackActive?: boolean | undefined;
  readonly fallbackReason?: string | undefined;
  readonly spinnerTick?: number | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const tick = input.spinnerTick ?? 0;
  const clamped = Math.max(0, Math.min(AUTONOMY_LEVEL_SPECS.length - 1, input.selectedIndex));
  const focused = AUTONOMY_LEVEL_SPECS[clamped]!;
  const stopColors = [tokens.info, tokens.primary, tokens.accent, tokens.warning, '#f5a97a', tokens.error];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Autonomy Slider',
    sub: focused.label,
    cap: focused.level === 'yolo' ? 'danger' : focused.level === 'high' || focused.level === 'max' ? 'warning' : 'brand',
    hints: input.confirmingYolo
      ? [['⏎', 'confirm YOLO!'], ['esc', 'cancel']]
      : [['←→/↑↓', 'slide'], ['⏎', 'apply'], ['esc', 'close']],
    width: Math.min(90, Math.max(46, input.cols - 4)),
    height: fitModalHeight(input.rows, 15),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  // Progressive full-width slider bar + aligned stop labels across top of modal
  const innerW = frame.r - frame.l + 1;
  const barRows = drawAutonomyBar(frame.canvas, frame.l + 1, frame.top, innerW - 2, clamped, tick, tokens, undefined, true);

  const bodyTop = frame.top + barRows + 1;
  const rows: KitRow[] = AUTONOMY_LEVEL_SPECS.map((spec, idx) => ({
    label: spec.label,
    right: spec.level === input.currentLevel
      ? 'active'
      : (spec.level === 'medium' || spec.level === 'high')
        ? 'System One'
        : undefined,
    rightFg: spec.level === input.currentLevel ? tokens.success : tokens.textFaint,
    selected: idx === clamped,
    current: spec.level === input.currentLevel,
    danger: spec.level === 'yolo' && input.confirmingYolo === true,
    hitId: `autonomy:${idx}`,
  }));

  const twoCol = !frame.canvas.compact && innerW >= 68;
  if (twoCol) {
    const listX1 = frame.l + Math.floor(innerW * 0.42);
    drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(5, frame.bottom - bodyTop + 1));
    const lines: InsetLine[] = [
      { text: focused.label, style: { fg: stopColors[clamped] ?? tokens.brand, bold: true } },
      ...(input.confirmingYolo
        ? [{ text: '▲ Confirm YOLO! Press Enter again to auto-approve all actions (hard floor still enforced), or Esc to cancel.', style: { fg: tokens.error, bold: true } }]
        : []),
      { text: focused.description, style: { fg: tokens.text } },
      ...(input.fallbackActive
        ? [{ text: '' }, { text: `⚠ Decision model unavailable — falling back to low (HITL). ${input.fallbackReason ?? ''}`, style: { fg: tokens.warning, bold: true } }]
        : input.decisionModelAvailable === true
          ? [{ text: '' }, { text: '● System One decision model ready for Medium and High autonomy.', style: { fg: tokens.success } }]
          : input.decisionModelAvailable === false
            ? [{ text: '' }, { text: '○ No System One model configured yet. Medium and High fall back to Low (HITL) until configured.', style: { fg: tokens.textMuted } }]
            : []),
    ];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    const listBottom = Math.max(bodyTop, frame.bottom - 2);
    drawList(frame.canvas, { rows, top: bodyTop, bottom: listBottom, x0: frame.l, x1: frame.r });
    const postureLine: { readonly text: string; readonly fg: string; readonly bold: boolean } | null = input.fallbackActive
      ? {
          text: `⚠ Decision model unavailable — falling back to low (HITL).${input.fallbackReason ? ` ${input.fallbackReason}` : ''}`,
          fg: tokens.warning,
          bold: true,
        }
      : input.decisionModelAvailable === false
        ? {
            text: '○ No System One model configured yet (medium/high fall back to low HITL).',
            fg: tokens.textMuted,
            bold: false,
          }
        : input.decisionModelAvailable === true
          ? {
              text: '● System One decision model ready for Medium and High autonomy.',
              fg: tokens.success,
              bold: false,
            }
          : null;
    if (frame.bottom - 1 > listBottom && postureLine) {
      if (input.confirmingYolo) {
        frame.canvas.put(frame.l, frame.bottom - 1, clipText(postureLine.text, innerW), {
          fg: postureLine.fg,
          bold: postureLine.bold,
        });
        frame.canvas.put(frame.l, frame.bottom, clipText('▲ Confirm YOLO! Press Enter again or Esc to cancel.', innerW), {
          fg: tokens.error,
          bold: true,
        });
      } else {
        frame.canvas.put(frame.l, frame.bottom - 1, clipText(focused.description, innerW), {
          fg: tokens.textMuted,
        });
        frame.canvas.put(frame.l, frame.bottom, clipText(postureLine.text, innerW), {
          fg: postureLine.fg,
          bold: postureLine.bold,
        });
      }
    } else {
      const statusMsg = input.confirmingYolo
        ? '▲ Confirm YOLO! Press Enter again or Esc to cancel.'
        : input.fallbackActive && postureLine
          ? postureLine.text
          : focused.description;
      frame.canvas.put(frame.l, frame.bottom, clipText(statusMsg, innerW), {
        fg: input.confirmingYolo ? tokens.error : input.fallbackActive ? tokens.warning : tokens.textMuted,
        bold: Boolean(input.confirmingYolo || input.fallbackActive),
      });
    }
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 10. Two-Column Interactive Theme Picker Modal (`/theme`) with Live Preview Card
// ---------------------------------------------------------------------------

export function buildThemePickerModal(input: {
  readonly themes: readonly TuiThemePalette[];
  readonly activeThemeId: string;
  readonly selectedIndex: number;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const clamped = input.themes.length > 0 ? Math.max(0, Math.min(input.themes.length - 1, input.selectedIndex)) : 0;
  const focused = input.themes[clamped];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Theme Picker',
    sub: `${input.themes.length} themes · live preview`,
    hints: [['↑↓', 'preview'], ['⏎', 'apply'], ['esc', 'revert']],
    height: fitModalHeight(input.rows, Math.max(12, Math.min(18, input.themes.length + 1))),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const rows: KitRow[] = input.themes.map((t, idx) => {
    const tt = getThemeTokens(t);
    return {
      spans: [
        { text: '●', fg: tt.brand },
        { text: ' ' },
        { text: '●', fg: tt.brandEnd },
        { text: ' ' },
        { text: '●', fg: tt.accent },
        { text: '  ' },
        { text: t.name },
      ],
      right: t.id === input.activeThemeId ? 'active' : t.id,
      rightFg: t.id === input.activeThemeId ? tokens.success : tokens.textFaint,
      selected: idx === clamped,
      current: t.id === input.activeThemeId,
      hitId: `theme:${idx}`,
    };
  });

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72 && focused;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.52);
    const res = drawList(frame.canvas, { rows, top: frame.top, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);

    // Live mini-TUI preview painted in the focused theme's OWN colors!
    const pt = getThemeTokens(focused);
    const p = inset(frame.canvas, listX1 + 3, frame.top, frame.r - (listX1 + 3) + 1, Math.max(8, frame.bottom - frame.top + 1), pt.backgroundPanel);
    let y = p.top;
    frame.canvas.gradFg(p.l, y, 'GoodVibes', pt.brand, pt.brandEnd, { bold: true, bg: pt.backgroundPanel });
    frame.canvas.put(p.l + 10, y, '4.0.0', { fg: pt.textFaint, bg: pt.backgroundPanel });
    y += 2;
    if (y <= p.bottom) {
      const cardW = Math.max(8, p.r - p.l);
      frame.canvas.fill(p.l + 1, y, cardW, 1, pt.backgroundElement);
      frame.canvas.put(p.l, y, '┃', { fg: pt.secondary, bg: pt.backgroundPanel });
      frame.canvas.put(p.l + 3, y, clipText('Audit src/rate-limit.ts', cardW - 3), { fg: pt.text, bg: pt.backgroundElement });
      y += 2;
    }
    if (y <= p.bottom) {
      frame.canvas.put(p.l, y, '✓', { fg: pt.success, bg: pt.backgroundPanel });
      frame.canvas.put(p.l + 2, y, clipText('Reading src/rate-limit.ts', p.r - p.l - 2), { fg: pt.textMuted, bg: pt.backgroundPanel });
      y += 2;
    }
    if (y <= p.bottom) {
      frame.canvas.put(p.l, y, clipText('const limit = 100;', p.r - p.l + 1), { fg: pt.primary, bg: pt.backgroundPanel });
      y += 2;
    }
    if (y <= p.bottom) {
      let sx = p.l;
      for (const [hex, name] of [
        [pt.brand, 'brand'], [pt.accent, 'accent'], [pt.success, 'ok'], [pt.warning, 'warn'], [pt.error, 'err'],
      ] as const) {
        if (sx + name.length + 4 > p.r) break;
        sx = frame.canvas.put(sx, y, '●', { fg: hex, bg: pt.backgroundPanel });
        sx = frame.canvas.put(sx + 1, y, name, { fg: pt.textFaint, bg: pt.backgroundPanel }) + 2;
      }
      y += 2;
    }
    if (y <= p.bottom) {
      frame.canvas.put(p.l, y, clipText(`Palette: ${focused.name} (${focused.id})`, p.r - p.l + 1), { fg: pt.textFaint, bg: pt.backgroundPanel });
    }
  } else {
    const res = drawList(frame.canvas, { rows, top: frame.top, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 11. Two-Column Interactive Session Picker Modal (`/sessions`)
// ---------------------------------------------------------------------------

export interface SessionModalEntry {
  readonly id: string;
  readonly title: string;
  readonly driverId: string;
  readonly model?: string | undefined;
  readonly status: string;
  readonly branchName?: string | undefined;
  readonly messageCount?: number | undefined;
  readonly updatedAt?: number | undefined;
}

export function filterSessionModalEntries(
  items: readonly SessionModalEntry[],
  query: string,
): SessionModalEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  const score = (s: SessionModalEntry): number => {
    const title = s.title.toLowerCase();
    const branch = (s.branchName ?? '').toLowerCase();
    const model = (s.model ?? '').toLowerCase();
    const driver = s.driverId.toLowerCase();
    const id = s.id.toLowerCase();
    if (title === q || id === q) return 100;
    if (title.startsWith(q)) return 90;
    if (title.includes(q)) return 80;
    if (branch.includes(q)) return 70;
    if (model.includes(q) || driver.includes(q)) return 60;
    if (id.includes(q)) return 40;
    return 0;
  };
  return items
    .map((item) => ({ item, s: score(item) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.item);
}

export function buildSessionPickerModal(input: {
  readonly sessions: readonly SessionModalEntry[];
  readonly activeSessionId: string;
  readonly query: string;
  readonly selectedIndex: number;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const filtered = filterSessionModalEntries(input.sessions, input.query);
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Sessions',
    hints: [['↑↓', 'move'], ['⏎', 'switch'], ['ctrl+n', 'new session'], ['esc', 'close']],
    height: fitModalHeight(input.rows, Math.max(14, input.sessions.length + 4)),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  searchRow(frame, frame.top, input.query, 'Search sessions by title, driver, or model', `${filtered.length} sessions`);

  const bodyTop = frame.top + 2;
  const rows: KitRow[] = filtered.length === 0
    ? [{ label: 'No sessions found. Press Ctrl+N to start a new session.', muted: true }]
    : filtered.map((s, idx) => ({
        mark: s.id === input.activeSessionId ? '●' : undefined,
        markFg: tokens.success,
        label: s.title,
        right: `${s.driverId}${s.model ? `:${s.model}` : ''}`,
        selected: idx === clamped,
        current: s.id === input.activeSessionId,
        hitId: `session:${idx}`,
      }));

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.56);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(4, frame.bottom - bodyTop + 1));
    const lines: InsetLine[] = focused
      ? [
          { text: focused.title, style: { fg: tokens.text, bold: true } },
          { text: focused.id, style: { fg: tokens.textFaint } },
          { text: '' },
          { text: `Driver: ${focused.driverId}`, style: { fg: tokens.brand } },
          { text: `Model: ${focused.model ?? 'default'}`, style: { fg: tokens.textMuted } },
          ...(focused.branchName ? [{ text: `Branch: ${focused.branchName}`, style: { fg: tokens.textMuted } }] : []),
          ...(typeof focused.messageCount === 'number' ? [{ text: `Messages: ${focused.messageCount}`, style: { fg: tokens.textMuted } }] : []),
          { text: `Status: ${focused.status}`, style: { fg: focused.status === 'running' ? tokens.success : tokens.textMuted } },
          ...(focused.updatedAt ? [{ text: `Updated: ${new Date(focused.updatedAt).toLocaleString()}`, style: { fg: tokens.textFaint } }] : []),
        ]
      : [{ text: 'Select a session to switch to it, or press Ctrl+N to start a new one.', style: { fg: tokens.textFaint } }];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 12. Two-Column Interactive Modules Modal (`/modules`)
// ---------------------------------------------------------------------------

export interface ModuleModalEntry {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  readonly description: string;
  readonly enabled: boolean;
}

export function filterModuleModalEntries(
  items: readonly ModuleModalEntry[],
  query: string,
): ModuleModalEntry[] {
  const q = query.trim().toLowerCase();
  if (q) {
    const score = (m: ModuleModalEntry): number => {
      const id = m.id.toLowerCase();
      const name = m.name.toLowerCase();
      const cat = m.category.toLowerCase();
      const desc = m.description.toLowerCase();
      if (id === q || name === q) return 100;
      if (id.startsWith(q) || name.startsWith(q)) return 85;
      if (id.includes(q) || name.includes(q)) return 70;
      if (cat.includes(q)) return 50;
      if (desc.includes(q)) return 30;
      return 0;
    };
    return items
      .map((m) => ({ m, s: score(m) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.m);
  }
  // Group deterministically by category when browsing unfiltered so `✦ category` headers align 1:1 with `selectedIndex`
  const byCat = new Map<string, ModuleModalEntry[]>();
  for (const m of items) {
    const cat = m.category || 'extension';
    const list = byCat.get(cat) ?? [];
    list.push(m);
    byCat.set(cat, list);
  }
  const ordered: ModuleModalEntry[] = [];
  for (const list of byCat.values()) ordered.push(...list);
  return ordered;
}

export function buildModulesModal(input: {
  readonly modules: readonly ModuleModalEntry[];
  readonly query: string;
  readonly selectedIndex: number;
  readonly statusNotice?: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const filtered = filterModuleModalEntries(input.modules, input.query);
  const enabledCount = input.modules.filter((m) => m.enabled).length;
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];

  const totalCatCount = new Set(input.modules.map((m) => m.category || 'extension')).size;
  const frame = beginModal(input.cols, input.rows, {
    title: 'Opt-In Modules',
    sub: `${enabledCount}/${input.modules.length} enabled`,
    hints: [['↑↓', 'move'], [input.query.length > 0 ? '⏎' : 'space/⏎', 'toggle live'], ['ctrl+u', 'clear'], ['esc', 'close']],
    height: fitModalHeight(input.rows, Math.max(12, input.modules.length + totalCatCount + 3)),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  searchRow(frame, frame.top, input.query, 'Search modules by id, category, or capability', `${filtered.length} modules`);

  const bodyTop = frame.top + 2;
  const searching = input.query.trim().length > 0;
  const rows: KitRow[] = [];
  if (filtered.length === 0) {
    rows.push({ label: 'No matching modules.', muted: true });
  } else {
    let lastCat: string | undefined;
    filtered.forEach((m, idx) => {
      const cat = m.category || 'extension';
      if (!searching && cat !== lastCat) {
        rows.push({ header: cat });
        lastCat = cat;
      }
      rows.push({
        mark: m.enabled ? '●' : '○',
        markFg: m.enabled ? tokens.success : tokens.textFaint,
        label: m.id,
        desc: searching ? `${m.name} · ${cat}` : m.name,
        right: m.enabled ? '● on' : '○ off',
        rightFg: m.enabled ? tokens.success : tokens.textFaint,
        selected: idx === clamped,
        hitId: `module:${idx}`,
      });
    });
  }

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.58);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(4, frame.bottom - bodyTop + 1));
    const noticeLines: InsetLine[] = input.statusNotice
      ? [{ text: `✓ ${sanitizeModalInput(input.statusNotice)}`, style: { fg: tokens.success, bold: true } }, { text: '' }]
      : [];
    const lines: InsetLine[] = [
      ...noticeLines,
      ...(focused
        ? [
            { text: focused.name, style: { fg: tokens.text, bold: true } },
            { text: `${focused.id} · ${focused.category}`, style: { fg: tokens.brand } },
            { text: '' },
            { text: `Status: ${focused.enabled ? 'Enabled (active live)' : 'Disabled (zero tables, timers, or RPCs)'}`, style: { fg: focused.enabled ? tokens.success : tokens.textFaint } },
            { text: '' },
            { text: focused.description, style: { fg: tokens.textMuted } },
          ]
        : [{ text: 'All opt-in modules load lazily via defineModule(...) with zero overhead when off.', style: { fg: tokens.textFaint } }]),
    ];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    let curTop = bodyTop;
    const innerW = Math.max(1, frame.r - frame.l + 1);
    if (input.statusNotice && curTop <= frame.bottom) {
      frame.canvas.put(frame.l, curTop, clipText(input.statusNotice, innerW), { fg: tokens.success, bold: true });
      curTop += 1;
    }
    const res = drawList(frame.canvas, { rows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 13. Purpose-Built Two-Column Keyboard Shortcuts & Help Modal (`?` / `/help`)
// ---------------------------------------------------------------------------

interface ShortcutSection {
  readonly title: string;
  readonly items: ReadonlyArray<readonly [string, string]>;
}

const SHORTCUT_SECTIONS: readonly ShortcutSection[] = [
  {
    title: 'Navigation & Modals',
    items: [
      ['Ctrl+K', 'Command Palette'],
      ['Shift+Tab', 'Cycle Autonomy (off–YOLO)'],
      ['F2 / Ctrl+O', 'Toggle Agents & Fleet'],
      ['Ctrl+F', 'Search in transcript'],
      ['Ctrl+R', 'Reverse history search'],
      ['Ctrl+G m/d/c', 'Models / Diff / Context'],
      ['Ctrl+G b/p/s', 'Bookmarks / MCP / Setup'],
      ['?', 'Open Shortcuts reference'],
    ],
  },
  {
    title: 'Composer & Editing',
    items: [
      ['Enter', 'Send prompt / command'],
      ['Shift+Enter', 'Newline (or Ctrl+J)'],
      ['Tab', 'Complete /slash or @file'],
      ['Alt+E', 'Edit prompt in $EDITOR'],
      ['Ctrl+A / E', 'Line start / line end'],
      ['Ctrl+U / K', 'Kill to start / to end'],
      ['Ctrl+Y / Alt+Y', 'Yank / cycle kill ring'],
      ['Ctrl+Z / Esc', 'Undo / cancel active turn'],
    ],
  },
  {
    title: 'Work Tree & Selection',
    items: [
      ['Alt+↑', 'Focus git-graph Work Tree'],
      ['← / → / Enter', 'Fold / expand tool bead'],
      ['y / s / b', 'Copy / save / bookmark'],
      ['Alt+A', 'Transcript Block Actions'],
      ['Shift+Arrows', 'Keyboard text selection'],
      ['PgUp / PgDn', 'Scroll transcript history'],
    ],
  },
  {
    title: 'Slash Commands',
    items: [
      ['/settings', 'Interactive Settings'],
      ['/autonomy', '6-stop Autonomy Slider'],
      ['/model /theme', 'Models & Theme Picker'],
      ['/diff /context', 'Diff & Token Inspector'],
      ['/mcp /modules', 'MCP & Opt-In Modules'],
      ['/sessions /new', 'Switch or create session'],
    ],
  },
];

type ShortcutColumnRow =
  | { readonly kind: 'blank' }
  | { readonly kind: 'header'; readonly title: string }
  | { readonly kind: 'item'; readonly key: string; readonly desc: string };

function flattenShortcutSections(secs: readonly ShortcutSection[]): ShortcutColumnRow[] {
  const out: ShortcutColumnRow[] = [];
  secs.forEach((sec, sIdx) => {
    if (sIdx > 0) out.push({ kind: 'blank' });
    out.push({ kind: 'header', title: sec.title });
    for (const [key, desc] of sec.items) {
      out.push({ kind: 'item', key, desc });
    }
  });
  return out;
}

export function measureShortcutsModalScroll(cols: number, rows: number): {
  readonly totalRows: number;
  readonly visibleRows: number;
  readonly maxScroll: number;
} {
  const twoCol = cols >= 88;
  const leftRows = flattenShortcutSections([SHORTCUT_SECTIONS[0]!, SHORTCUT_SECTIONS[2]!]);
  const rightRows = flattenShortcutSections([SHORTCUT_SECTIONS[1]!, SHORTCUT_SECTIONS[3]!]);
  const allRows = flattenShortcutSections(SHORTCUT_SECTIONS);
  const totalRows = twoCol ? Math.max(leftRows.length, rightRows.length) : allRows.length;
  const desiredBody = totalRows + 1;
  const layout = computeModalFrameLayout(cols, rows, {
    hints: [['↑↓/PgUp/PgDn', 'scroll'], ['esc / ?', 'close']],
    height: fitModalHeight(rows, desiredBody),
    center: true,
  });
  const visibleRows = Math.max(1, layout.bottom - layout.top + 1);
  return {
    totalRows,
    visibleRows,
    maxScroll: Math.max(0, totalRows - visibleRows),
  };
}

export function buildShortcutsHelpModal(input: {
  readonly cols: number;
  readonly rows: number;
  readonly scrollOffset?: number | undefined;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const twoCol = input.cols >= 88;
  const leftRows = flattenShortcutSections([SHORTCUT_SECTIONS[0]!, SHORTCUT_SECTIONS[2]!]);
  const rightRows = flattenShortcutSections([SHORTCUT_SECTIONS[1]!, SHORTCUT_SECTIONS[3]!]);
  const allRows = flattenShortcutSections(SHORTCUT_SECTIONS);
  const totalRows = twoCol ? Math.max(leftRows.length, rightRows.length) : allRows.length;
  const desiredBody = totalRows + 1;
  const scrollMetrics = measureShortcutsModalScroll(input.cols, input.rows);
  const scrollable = scrollMetrics.maxScroll > 0;

  const frame = beginModal(input.cols, input.rows, {
    title: 'GoodVibes Keyboard Shortcuts',
    sub: 'rebindable via ~/.goodvibes/v4/keybindings.json',
    hints: scrollable ? [['↑↓/PgUp/PgDn', 'scroll'], ['esc / ?', 'close']] : [['esc / ?', 'close']],
    height: fitModalHeight(input.rows, desiredBody),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const visibleRows = Math.max(1, frame.bottom - frame.top + 1);
  const maxScroll = Math.max(0, totalRows - visibleRows);
  const offset = Math.max(0, Math.min(maxScroll, input.scrollOffset ?? 0));
  frame.hintRight = scrollCountText(offset, Math.max(0, totalRows - offset - visibleRows));

  const drawRowsColumn = (colRows: readonly ShortcutColumnRow[], x0: number, x1: number): void => {
    const colW = Math.max(18, x1 - x0 + 1);
    const keyColW = Math.min(17, Math.max(12, Math.floor(colW * 0.4)));
    for (let i = 0; i < visibleRows; i += 1) {
      const y = frame.top + i;
      if (y > frame.bottom) break;
      const row = colRows[offset + i];
      if (!row || row.kind === 'blank') continue;
      if (row.kind === 'header') {
        frame.canvas.gradFg(x0, y, '✦', tokens.brand, tokens.brandEnd);
        frame.canvas.put(x0 + 2, y, clipText(row.title.toLowerCase(), colW - 2), { fg: tokens.accent, bold: true });
      } else {
        drawKeycap(frame.canvas, x0, y, row.key);
        const descX = x0 + keyColW;
        const descW = Math.max(4, x1 - descX + 1);
        frame.canvas.put(descX, y, clipText(row.desc, descW), { fg: tokens.textMuted });
      }
    }
  };

  if (twoCol) {
    const innerW = frame.r - frame.l + 1;
    const midGap = 4;
    const leftW = Math.floor((innerW - midGap) / 2);
    drawRowsColumn(leftRows, frame.l, frame.l + leftW - 1);
    drawRowsColumn(rightRows, frame.l + leftW + midGap, frame.r);
  } else {
    drawRowsColumn(allRows, frame.l, frame.r);
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 15. Providers & Auth Workspace Modal (`/providers`, `/login`)
// ---------------------------------------------------------------------------

export type ProviderFilterTab = 'all' | 'subscriptions' | 'configured' | 'unconfigured';

export type SubscriptionAuthKind = 'openai-codex' | 'github-copilot' | 'claude-code' | 'codex';

export interface ProviderModalEntry {
  readonly id: string;
  readonly displayName: string;
  readonly protocol?: string | undefined;
  readonly defaultBaseUrl?: string | undefined;
  readonly apiKeyEnv?: string | undefined;
  readonly altApiKeyEnv?: string | undefined;
  readonly configured: boolean;
  readonly localOnly?: boolean | undefined;
  readonly subscriptionProvider?: SubscriptionAuthKind | undefined;
  readonly defaultModels: readonly string[];
  readonly modelCount?: number | undefined;
}

export interface ProviderOAuthModalState {
  readonly flowId: string;
  readonly provider: SubscriptionAuthKind;
  readonly kind: 'pkce' | 'device-code' | 'harness';
  readonly authorizationUrl?: string | undefined;
  readonly verificationUri?: string | undefined;
  readonly userCode?: string | undefined;
  readonly localCallbackListening?: boolean | undefined;
  readonly expiresInSec?: number | undefined;
  readonly message?: string | undefined;
}

export function filterProviderModalEntries(
  providers: readonly ProviderModalEntry[],
  query: string,
  filter: ProviderFilterTab,
): ProviderModalEntry[] {
  const q = query.trim().toLowerCase();
  const base = providers.filter((p) => {
    if (filter === 'subscriptions' && !p.subscriptionProvider) return false;
    if (filter === 'configured' && !p.configured) return false;
    if (filter === 'unconfigured' && p.configured) return false;
    if (!q) return true;
    const displayLabel = (p.displayName ?? p.id).toLowerCase();
    return (
      p.id.toLowerCase().includes(q)
      || displayLabel.includes(q)
      || (p.apiKeyEnv ?? '').toLowerCase().includes(q)
      || (p.subscriptionProvider ? 'subscription oauth login'.includes(q) : false)
      || (p.defaultModels ?? []).some((m) => m.toLowerCase().includes(q))
    );
  });
  const score = (p: ProviderModalEntry): number => {
    if (!q) return (p.configured ? 10 : 0) + (p.subscriptionProvider ? 5 : 0);
    const id = p.id.toLowerCase();
    const name = (p.displayName ?? p.id).toLowerCase();
    const env = (p.apiKeyEnv ?? '').toLowerCase();
    if (id === q) return 100;
    if (id.startsWith(q)) return 90;
    if (name.startsWith(q)) return 80;
    if (id.includes(q)) return 70;
    if (name.includes(q)) return 60;
    if (env.includes(q)) return 40;
    return 10;
  };
  return [...base].sort((a, b) => score(b) - score(a) || Number(b.configured) - Number(a.configured) || a.id.localeCompare(b.id));
}

export function buildProvidersModal(input: {
  readonly providers: readonly ProviderModalEntry[];
  readonly query: string;
  readonly filter: ProviderFilterTab;
  readonly selectedIndex: number;
  readonly mode: 'browse' | 'set-key' | 'oauth-pending';
  readonly keyDraft: string;
  readonly setKeyTarget?: { readonly id: string; readonly displayName: string; readonly apiKeyEnv?: string | undefined } | undefined;
  readonly codeDraft?: string | undefined;
  readonly oauthInfo?: ProviderOAuthModalState | undefined;
  readonly refreshing?: boolean | undefined;
  readonly statusNotice?: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const filtered = filterProviderModalEntries(input.providers, input.query, input.filter);
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];
  const configuredCount = input.providers.filter((p) => p.configured).length;
  const subCount = input.providers.filter((p) => Boolean(p.subscriptionProvider)).length;

  const rows: KitRow[] = filtered.map((p, idx) => ({
    mark: p.configured ? '●' : '○',
    markFg: p.configured ? tokens.success : tokens.textFaint,
    label: p.id,
    desc: p.displayName ?? p.id,
    right: p.subscriptionProvider
      ? (p.configured ? 'sub · on' : 'OAuth sub')
      : (p.modelCount && p.modelCount > 0 ? `${p.modelCount} ${p.modelCount === 1 ? 'model' : 'models'}` : p.configured ? 'ready' : 'off'),
    rightFg: p.configured ? tokens.success : p.subscriptionProvider ? tokens.brand : tokens.textFaint,
    muted: !p.configured && !p.subscriptionProvider,
    selected: idx === clamped,
    hitId: `prov:${idx}`,
  }));
  if (rows.length === 0) {
    rows.push({ label: 'No providers match the active filter.', muted: true });
  }

  const hints: KitHint[] = input.mode === 'set-key'
    ? [['⏎', 'save key'], ['esc', 'cancel']]
    : input.mode === 'oauth-pending'
      ? (input.oauthInfo?.kind === 'device-code'
          ? [['ctrl+y', 'copy code'], ['esc', 'cancel']]
          : [['⏎', 'submit code/url'], ['ctrl+y', 'copy url'], ['esc', 'cancel']])
      : [['↑↓', 'move'], ['⏎', focused?.subscriptionProvider ? 'sign in' : 'configure'], ['ctrl+o', 'models'], ['ctrl+x', 'sign out'], ['esc', 'close']];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Providers & Auth',
    sub: `${configuredCount} of ${input.providers.length} configured${input.refreshing ? ' · refreshing…' : ''}`,
    hints,
    height: fitModalHeight(input.rows, Math.max(22, Math.min(28, input.providers.length + 10))),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  searchRow(frame, frame.top, input.query, 'Search providers, subscriptions, or env keys', `${filtered.length} ${filtered.length === 1 ? 'provider' : 'providers'}`);
  if (frame.top + 2 <= frame.bottom) {
    drawTabs(
      frame.canvas,
      frame.l,
      frame.top + 2,
      [
        { id: 'pfilt:all', label: `all (${input.providers.length})`, active: input.filter === 'all' },
        { id: 'pfilt:subscriptions', label: `subscriptions (${subCount})`, active: input.filter === 'subscriptions' },
        { id: 'pfilt:configured', label: `ready (${configuredCount})`, active: input.filter === 'configured' },
        { id: 'pfilt:unconfigured', label: `off (${input.providers.length - configuredCount})`, active: input.filter === 'unconfigured' },
        { id: 'prefresh', label: input.refreshing ? '⟳ refreshing' : '↻ refresh', active: Boolean(input.refreshing) },
      ],
      frame.r,
    );
  }

  const bodyTop = frame.top + 4;
  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  const keyTarget = input.setKeyTarget ?? focused;
  const buildSubmodeLines = (): InsetLine[] => {
    if (input.mode === 'set-key' && keyTarget) {
      const masked = input.keyDraft.length > 0 ? '•'.repeat(Math.min(28, input.keyDraft.length)) : '';
      return [
        { text: `Configure ${keyTarget.displayName ?? keyTarget.id} (${keyTarget.id})`, style: { fg: tokens.text, bold: true } },
        { text: `Enter ${keyTarget.apiKeyEnv ?? `${keyTarget.id.toUpperCase()}_API_KEY`}:`, style: { fg: tokens.brand, bold: true } },
        { text: `▏ ${masked}▌`, style: { fg: tokens.text } },
        { text: 'Stored encrypted in the local vault; Enter to save, Esc to cancel.', style: { fg: tokens.textFaint } },
      ];
    }
    if (input.mode === 'oauth-pending' && input.oauthInfo) {
      const oi = input.oauthInfo;
      if (oi.kind === 'device-code') {
        return [
          { text: 'OAuth Device Sign-In (polling automatically…)', style: { fg: tokens.brand, bold: true } },
          ...(oi.verificationUri ? [{ text: `Open: ${oi.verificationUri}`, style: { fg: tokens.text } }] : []),
          ...(oi.userCode ? [{ text: `Code: ${oi.userCode}`, style: { fg: tokens.success, bold: true } }] : []),
          { text: 'Press Ctrl+Y to copy code · Esc to cancel.', style: { fg: tokens.textFaint } },
        ];
      }
      const urlDisplay = oi.authorizationUrl
        ? (oi.authorizationUrl.length > 84 ? `${oi.authorizationUrl.slice(0, 81)}…` : oi.authorizationUrl)
        : '';
      const rawCodeDraft = input.codeDraft ?? '';
      const maskedCode = rawCodeDraft.length > 0 ? '•'.repeat(Math.min(28, rawCodeDraft.length)) : '';
      return [
        { text: oi.localCallbackListening ? '● Browser sign-in open (listening on localhost:1455…)' : 'Open sign-in URL in browser, then paste callback URL/code:', style: { fg: tokens.brand, bold: true } },
        ...(urlDisplay ? [{ text: urlDisplay, style: { fg: tokens.textMuted } }] : []),
        { text: `Paste callback URL or code: ▏ ${maskedCode}▌`, style: { fg: tokens.text } },
        { text: 'Auto-completes on local browser redirect, or press Enter after paste. Ctrl+Y copies full URL.', style: { fg: tokens.textFaint } },
      ];
    }
    return [];
  };
  const submodeLines = buildSubmodeLines();
  if (bodyTop <= frame.bottom && twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.50);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(0, frame.bottom - bodyTop + 1));
    const lines: InsetLine[] = [
      ...(input.statusNotice
        ? [{ text: input.statusNotice, style: { fg: tokens.success, bold: true } }, { text: '' }]
        : []),
    ];
    if (submodeLines.length > 0) {
      if (focused) {
        lines.push(
          { text: focused.displayName ?? focused.id, style: { fg: tokens.text, bold: true } },
          { text: `${focused.id}${focused.subscriptionProvider ? ' · OAuth subscription' : focused.protocol ? ` · ${focused.protocol}` : ''}`, style: { fg: tokens.brand } },
          { text: '' },
          { text: `Status: ${focused.configured ? '● signed in / configured' : '○ not configured'}`, style: { fg: focused.configured ? tokens.success : tokens.warning } },
          { text: '' },
        );
      }
      lines.push(...submodeLines);
    } else if (focused) {
      lines.push(
        { text: focused.displayName ?? focused.id, style: { fg: tokens.text, bold: true } },
        { text: `${focused.id}${focused.subscriptionProvider ? ' · OAuth subscription' : focused.protocol ? ` · ${focused.protocol}` : ''}`, style: { fg: tokens.brand } },
        { text: '' },
        { text: `Status: ${focused.configured ? '● signed in / configured' : '○ not configured'}`, style: { fg: focused.configured ? tokens.success : tokens.warning } },
      );
      if (focused.subscriptionProvider) {
        lines.push({
          text: focused.subscriptionProvider === 'openai-codex'
            ? 'Auth: OpenAI ChatGPT / Codex OAuth PKCE (browser sign-in)'
            : focused.subscriptionProvider === 'github-copilot'
              ? 'Auth: GitHub Copilot OAuth Device Flow'
              : 'Auth: Claude Pro / Max CLI OAuth subscription',
          style: { fg: tokens.textMuted },
        });
      } else if (focused.apiKeyEnv) {
        lines.push({
          text: `Env key: ${focused.apiKeyEnv}${focused.altApiKeyEnv ? ` / ${focused.altApiKeyEnv}` : ''}`,
          style: { fg: tokens.textMuted },
        });
      } else if (focused.localOnly) {
        lines.push({ text: 'Auth: local loopback runtime (no API key required)', style: { fg: tokens.textMuted } });
      }
      const previewModels = (focused.defaultModels ?? []).slice(0, 3);
      if (previewModels.length > 0) {
        lines.push({ text: '' }, { text: 'Featured models:', style: { fg: tokens.textMuted } });
        for (const m of previewModels) {
          lines.push({ text: `  ${m}`, style: { fg: tokens.textFaint } });
        }
      }
      lines.push(
        { text: '' },
        {
          text: focused.subscriptionProvider
            ? (focused.configured
                ? 'Press Enter to re-authenticate, Ctrl+X to sign out, or Ctrl+O for models.'
                : 'Press Enter to start OAuth subscription sign-in.')
            : focused.localOnly
              ? 'Press Ctrl+R to probe local server, or Ctrl+O to browse models.'
              : 'Press Enter to set encrypted API key, Ctrl+X to remove, or Ctrl+O for models.',
          style: { fg: tokens.brand },
        },
      );
    } else {
      lines.push({ text: 'Select a provider or subscription to sign in or refresh live models.', style: { fg: tokens.textFaint } });
    }
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else if (bodyTop <= frame.bottom) {
    let curTop = bodyTop;
    const innerW = Math.max(1, frame.r - frame.l + 1);
    if (input.statusNotice && curTop <= frame.bottom) {
      frame.canvas.put(frame.l, curTop, clipText(input.statusNotice, innerW), { fg: tokens.success, bold: true });
      curTop += 1;
    }
    if (submodeLines.length > 0 && curTop <= frame.bottom) {
      const promptH = Math.min(Math.max(4, submodeLines.length + 2), frame.bottom - curTop + 1);
      const p = inset(frame.canvas, frame.l, curTop, innerW, promptH);
      insetLines(frame.canvas, p, p.l, p.top, submodeLines);
      const afterPromptTop = curTop + promptH + 1;
      if (afterPromptTop <= frame.bottom) {
        const res = drawList(frame.canvas, { rows, top: afterPromptTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
        frame.hintRight = scrollCountText(res.above, res.below);
      }
    } else {
      const res = drawList(frame.canvas, { rows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
      frame.hintRight = scrollCountText(res.above, res.below);
    }
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 16. Drivers & Harnesses Modal (`/drivers`, `/driver`)
// ---------------------------------------------------------------------------

export interface DriverModalEntry {
  readonly id: string;
  readonly displayName: string;
  readonly installed: boolean;
  readonly authenticated?: boolean | undefined;
  readonly e2eTestingPaused?: boolean | undefined;
  readonly active?: boolean | undefined;
  readonly models?: readonly string[] | undefined;
}

export function buildDriversModal(input: {
  readonly drivers: readonly DriverModalEntry[];
  readonly selectedIndex: number;
  readonly statusNotice?: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const clamped = input.drivers.length > 0 ? Math.max(0, Math.min(input.drivers.length - 1, input.selectedIndex)) : 0;
  const focused = input.drivers[clamped];

  const rows: KitRow[] = input.drivers.map((d, idx) => ({
    mark: d.active ? '★' : d.installed ? '●' : '○',
    markFg: d.active ? tokens.brand : d.installed ? tokens.success : tokens.textFaint,
    label: d.displayName,
    desc: d.id,
    right: d.e2eTestingPaused ? 'paused' : d.active ? 'active' : d.authenticated ? 'auth' : d.installed ? 'ready' : 'missing',
    rightFg: d.e2eTestingPaused ? tokens.warning : d.active ? tokens.brand : d.installed ? tokens.success : tokens.textFaint,
    muted: !d.installed || Boolean(d.e2eTestingPaused),
    selected: idx === clamped,
    hitId: `drv:${idx}`,
  }));

  const frame = beginModal(input.cols, input.rows, {
    title: 'Agent Drivers & Harnesses',
    sub: `${input.drivers.filter((d) => d.installed).length} of ${input.drivers.length} installed`,
    hints: [['↑↓', 'move'], ['⏎', 'switch driver'], ['esc', 'close']],
    height: fitModalHeight(input.rows, Math.max(17, input.drivers.length + 8)),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.54);
    const res = drawList(frame.canvas, { rows, top: frame.top, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, frame.top, frame.r - (listX1 + 3) + 1, Math.max(3, frame.bottom - frame.top + 1));
    const lines: InsetLine[] = [
      ...(input.statusNotice ? [{ text: input.statusNotice, style: { fg: tokens.warning, bold: true } }, { text: '' }] : []),
      ...(focused
        ? [
            { text: focused.displayName, style: { fg: tokens.text, bold: true } },
            { text: `ID: ${focused.id}`, style: { fg: tokens.brand } },
            { text: '' },
            { text: `Installed: ${focused.installed ? 'yes' : 'no'}`, style: { fg: focused.installed ? tokens.success : tokens.warning } },
            { text: `Authenticated: ${focused.authenticated ? 'yes' : 'not detected'}`, style: { fg: focused.authenticated ? tokens.success : tokens.textMuted } },
            ...(focused.active ? [{ text: 'Current active harness for this session.', style: { fg: tokens.brand } }] : []),
            ...(focused.e2eTestingPaused
              ? [{ text: '' }, { text: 'Paused: live Antigravity execution is disabled until Google clarifies Terms of Service.', style: { fg: tokens.warning } }]
              : [{ text: '' }, { text: 'Press Enter to switch this session to this harness.', style: { fg: tokens.textFaint } }]),
          ]
        : [{ text: 'No drivers registered.', style: { fg: tokens.textFaint } }]),
    ];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    let curTop = frame.top;
    const innerW = Math.max(1, frame.r - frame.l + 1);
    if (input.statusNotice && curTop <= frame.bottom) {
      frame.canvas.put(frame.l, curTop, clipText(input.statusNotice, innerW), { fg: tokens.warning, bold: true });
      curTop += 1;
    }
    const res = drawList(frame.canvas, { rows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 17. Permissions, Rules & Exposure Modal (`/permissions`, `/rules`, `/exposure`)
// ---------------------------------------------------------------------------

export type PermissionsTab = 'rules' | 'never-run' | 'exposure';

export interface PermissionRuleEntry {
  readonly id: string;
  readonly toolName: string;
  readonly action: string;
  readonly scope: string;
}

export interface NeverRunEntry {
  readonly id: string;
  readonly pattern: string;
  readonly label?: string | undefined;
}

export interface ExposureEntry {
  readonly surface: string;
  readonly origin: string;
  readonly at: number;
}

export function buildPermissionsModal(input: {
  readonly tab: PermissionsTab;
  readonly permissionMode: string;
  readonly rules: readonly PermissionRuleEntry[];
  readonly neverRun: readonly NeverRunEntry[];
  readonly exposures: readonly ExposureEntry[];
  readonly selectedIndex: number;
  readonly addingNeverRun: boolean;
  readonly neverRunDraft: string;
  readonly statusNotice?: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const currentListLen =
    input.tab === 'rules'
      ? input.rules.length
      : input.tab === 'never-run'
        ? input.neverRun.length
        : input.exposures.length;
  const clamped = currentListLen > 0 ? Math.max(0, Math.min(currentListLen - 1, input.selectedIndex)) : 0;

  const rows: KitRow[] =
    input.tab === 'rules'
      ? input.rules.map((r, idx) => ({
          mark: r.action === 'allow' ? '●' : '✕',
          markFg: r.action === 'allow' ? tokens.success : tokens.error,
          label: r.toolName,
          desc: r.scope,
          right: r.action,
          rightFg: r.action === 'allow' ? tokens.success : tokens.error,
          selected: idx === clamped,
          hitId: `perm:${idx}`,
        }))
      : input.tab === 'never-run'
        ? input.neverRun.map((n, idx) => ({
            mark: '✕',
            markFg: tokens.error,
            label: n.pattern,
            desc: n.label,
            right: 'deny',
            rightFg: tokens.error,
            selected: idx === clamped,
            hitId: `perm:${idx}`,
          }))
        : input.exposures.map((e, idx) => ({
            mark: '!',
            markFg: tokens.warning,
            label: e.origin,
            desc: e.surface,
            right: safeIsoTime(e.at),
            selected: idx === clamped,
            hitId: `perm:${idx}`,
          }));

  if (rows.length === 0) {
    rows.push({
      label:
        input.tab === 'rules'
          ? 'No remembered permission rules.'
          : input.tab === 'never-run'
            ? 'No hard-deny never-run patterns configured.'
            : 'Session has no untrusted external-content exposure.',
      muted: true,
    });
  }

  const maxRows = Math.max(input.rules.length, input.neverRun.length, input.exposures.length, 6);
  const hints: KitHint[] = input.addingNeverRun
    ? [['⏎', 'add pattern'], ['esc', 'cancel']]
    : input.tab === 'rules'
      ? [['tab', 'section'], ['↑↓', 'move'], ['d', 'revoke'], ['esc', 'close']]
      : input.tab === 'never-run'
        ? [['tab', 'section'], ['↑↓', 'move'], ['a', 'add'], ['d', 'remove'], ['esc', 'close']]
        : [['tab', 'section'], ['↑↓', 'move'], ['c', 'clear exposure'], ['esc', 'close']];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Permissions & Safety',
    sub: `mode: ${input.permissionMode}`,
    hints,
    height: fitModalHeight(input.rows, Math.max(18, Math.min(24, maxRows + 9))),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  drawTabs(
    frame.canvas,
    frame.l,
    frame.top,
    [
      { id: 'ptab:rules', label: `Rules (${input.rules.length})`, active: input.tab === 'rules' },
      { id: 'ptab:never-run', label: `Never-Run (${input.neverRun.length})`, active: input.tab === 'never-run' },
      { id: 'ptab:exposure', label: `Exposure (${input.exposures.length})`, active: input.tab === 'exposure' },
    ],
    frame.r,
  );

  const bodyTop = frame.top + 2;
  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.56);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(3, frame.bottom - bodyTop + 1));
    const lines: InsetLine[] = [
      ...(input.statusNotice ? [{ text: input.statusNotice, style: { fg: tokens.success, bold: true } }, { text: '' }] : []),
    ];
    if (input.addingNeverRun) {
      lines.push(
        { text: 'Add Hard-Deny Pattern', style: { fg: tokens.brand, bold: true } },
        { text: 'Any matching command is unconditionally blocked across all autonomy levels.', style: { fg: tokens.textMuted } },
        { text: '' },
        { text: `▏ ${input.neverRunDraft}▌`, style: { fg: tokens.text } },
        { text: 'Press Enter to save, Esc to cancel.', style: { fg: tokens.textFaint } },
      );
    } else if (input.tab === 'rules') {
      const r = input.rules[clamped];
      if (r) {
        lines.push(
          { text: r.toolName, style: { fg: tokens.text, bold: true } },
          { text: `Action: ${r.action} · Scope: ${r.scope}`, style: { fg: r.action === 'allow' ? tokens.success : tokens.error } },
          { text: `Rule ID: ${r.id}`, style: { fg: tokens.textFaint } },
          { text: '' },
          { text: 'Press d to revoke this remembered rule.', style: { fg: tokens.textFaint } },
        );
      } else {
        lines.push({ text: 'Remembered allow/deny decisions appear here.', style: { fg: tokens.textFaint } });
      }
    } else if (input.tab === 'never-run') {
      const n = input.neverRun[clamped];
      if (n) {
        lines.push(
          { text: n.pattern, style: { fg: tokens.error, bold: true } },
          ...(n.label ? [{ text: n.label, style: { fg: tokens.textMuted } }] : []),
          { text: `ID: ${n.id}`, style: { fg: tokens.textFaint } },
          { text: '' },
          { text: 'Press a to add a new pattern, or d to remove.', style: { fg: tokens.textFaint } },
        );
      } else {
        lines.push(
          { text: 'Hard-deny patterns block matching shell commands even in max/YOLO autonomy.', style: { fg: tokens.textMuted } },
          { text: '' },
          { text: 'Press a to add a never-run pattern.', style: { fg: tokens.brand } },
        );
      }
    } else {
      const e = input.exposures[clamped];
      if (e) {
        lines.push(
          { text: e.origin, style: { fg: tokens.warning, bold: true } },
          { text: `Surface: ${e.surface}`, style: { fg: tokens.textMuted } },
          { text: `Recorded: ${safeIsoTimestamp(e.at)}`, style: { fg: tokens.textFaint } },
          { text: '' },
          { text: 'Press c to explicitly clear session exposure.', style: { fg: tokens.brand } },
        );
      } else {
        lines.push({ text: 'Clean session — no untrusted external content has been ingested.', style: { fg: tokens.success } });
      }
    }
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    let curTop = bodyTop;
    const innerW = Math.max(1, frame.r - frame.l + 1);
    if (input.statusNotice && curTop <= frame.bottom) {
      frame.canvas.put(frame.l, curTop, clipText(input.statusNotice, innerW), { fg: tokens.success, bold: true });
      curTop += 1;
    }
    if (input.addingNeverRun && curTop <= frame.bottom) {
      const promptLines: InsetLine[] = [
        { text: 'Add Hard-Deny Pattern', style: { fg: tokens.brand, bold: true } },
        { text: `▏ ${input.neverRunDraft}▌`, style: { fg: tokens.text } },
        { text: 'Press Enter to save, Esc to cancel.', style: { fg: tokens.textFaint } },
      ];
      const promptH = Math.min(5, frame.bottom - curTop + 1);
      const p = inset(frame.canvas, frame.l, curTop, innerW, promptH);
      insetLines(frame.canvas, p, p.l, p.top, promptLines);
      const afterTop = curTop + promptH + 1;
      if (afterTop <= frame.bottom) {
        const res = drawList(frame.canvas, { rows, top: afterTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
        frame.hintRight = scrollCountText(res.above, res.below);
      }
    } else {
      const res = drawList(frame.canvas, { rows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
      frame.hintRight = scrollCountText(res.above, res.below);
    }
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 18. Reusable Two-Column Resource Inspector Modal (`/memory`, `/skills`, `/schedules`, etc.)
// ---------------------------------------------------------------------------

export interface ResourceInspectorItem {
  readonly id: string;
  readonly label: string;
  readonly desc?: string | undefined;
  readonly right?: string | undefined;
  readonly status?: 'ok' | 'off' | 'warn' | undefined;
  readonly detailLines: readonly string[];
}

export function filterInspectorItems(
  items: readonly ResourceInspectorItem[],
  query: string,
): ResourceInspectorItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  const score = (item: ResourceInspectorItem): number => {
    const label = item.label.toLowerCase();
    const id = item.id.toLowerCase();
    const desc = (item.desc ?? '').toLowerCase();
    if (label === q || id === q) return 100;
    if (label.startsWith(q) || id.startsWith(q)) return 85;
    if (label.includes(q) || id.includes(q)) return 70;
    if (desc.includes(q)) return 40;
    if (item.detailLines.some((l) => l.toLowerCase().includes(q))) return 20;
    return 0;
  };
  return items
    .map((item) => ({ item, s: score(item) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.item.label.localeCompare(b.item.label))
    .map((x) => x.item);
}

export function buildResourceInspectorModal(input: {
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly emptyMessage: string;
  readonly items: readonly ResourceInspectorItem[];
  readonly query: string;
  readonly selectedIndex: number;
  readonly primaryHint?: string | undefined;
  readonly deleteHint?: string | undefined;
  readonly statusNotice?: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const filtered = filterInspectorItems(input.items, input.query);
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];

  const rows: KitRow[] = filtered.map((item, idx) => ({
    mark: item.status === 'ok' ? '●' : item.status === 'warn' ? '!' : item.status === 'off' ? '○' : '·',
    markFg: item.status === 'ok' ? tokens.success : item.status === 'warn' ? tokens.warning : tokens.textFaint,
    label: item.label,
    desc: item.desc,
    right: item.right,
    muted: item.status === 'off',
    selected: idx === clamped,
    hitId: `insp:${idx}`,
  }));
  if (rows.length === 0) {
    rows.push({ label: input.query ? `No items matching "${input.query}".` : input.emptyMessage, muted: true });
  }

  const hints: KitHint[] = [
    ['↑↓', 'move'],
    ...(input.primaryHint ? [['⏎', input.primaryHint] as KitHint] : []),
    ...(input.deleteHint ? [['ctrl+d', input.deleteHint] as KitHint] : []),
    ['ctrl+r', 'refresh'],
    ['esc', 'close'],
  ];

  const frame = beginModal(input.cols, input.rows, {
    title: input.title,
    sub: input.subtitle ?? `${input.items.length} item${input.items.length === 1 ? '' : 's'}`,
    hints,
    height: fitModalHeight(input.rows, Math.max(18, Math.min(24, input.items.length + 9))),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  searchRow(frame, frame.top, input.query, `Filter ${input.title.toLowerCase()}`, `${filtered.length} shown`);
  const bodyTop = frame.top + 2;
  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.54);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(3, frame.bottom - bodyTop + 1));
    const lines: InsetLine[] = [
      ...(input.statusNotice ? [{ text: input.statusNotice, style: { fg: tokens.success, bold: true } }, { text: '' }] : []),
      ...(focused
        ? [
            { text: focused.label, style: { fg: tokens.text, bold: true } },
            ...(focused.desc ? [{ text: focused.desc, style: { fg: tokens.brand } }] : []),
            { text: '' },
            ...focused.detailLines.map((line) => ({ text: line, style: { fg: tokens.textMuted } })),
          ]
        : [{ text: input.emptyMessage, style: { fg: tokens.textFaint } }]),
    ];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    let curTop = bodyTop;
    const innerW = Math.max(1, frame.r - frame.l + 1);
    if (input.statusNotice && curTop <= frame.bottom) {
      frame.canvas.put(frame.l, curTop, clipText(input.statusNotice, innerW), { fg: tokens.success, bold: true });
      curTop += 1;
    }
    const res = drawList(frame.canvas, { rows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
  }
  return finishModal(frame);
}

// Re-export NARROW_MODAL_BREAKPOINT for layout tests
export { NARROW_MODAL_BREAKPOINT };
