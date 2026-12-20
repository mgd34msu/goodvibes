import type { SurfaceLayer } from '../cell-grid.ts';
import {
  beginModal,
  clipText,
  computeModalFrameLayout,
  drawKeycap,
  drawList,
  drawMeter,
  finishModal,
  inset,
  insetLines,
  resolveKitTokens,
  scrollCountText,
  searchRow,
  type InsetLine,
  type KitHint,
  type KitRow,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { fitModalHeight } from './layout.ts';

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
