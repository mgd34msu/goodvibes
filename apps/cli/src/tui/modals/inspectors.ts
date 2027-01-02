import type { ChangeableContract, MessagingChannel, SavedTemplate } from '@goodvibes/client-runtime';
import { DATE_LANGUAGE, type ListedHook, type ScheduleList } from '@goodvibes/contracts';
import type { SurfaceLayer } from '../cell-grid.ts';
import type { KeybindingsManager } from '../keybindings.ts';
import { buildTuiShortcutSections, type GeneratedShortcutSection } from '../modal-key-contexts.ts';
import { collapseHome } from '../splash.ts';
import {
  beginModal,
  clipText,
  computeModalFrameLayout,
  drawKeycap,
  drawList,
  drawMeter,
  drawNarrowList,
  finishModal,
  firstLines,
  fitModalPresetHeight,
  inset,
  insetLines,
  MODAL_PAD_X,
  resolveKitTokens,
  scrollCountText,
  searchRow,
  wrapLines,
  type InsetLine,
  type KitHint,
  type KitRow,
  type ModalOptions,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { getDisplayWidth, wrapAnsiLine } from '../width.ts';
import { sanitizeModalInput, textRows } from './layout.ts';
import { NOT_LOADED, noticeLine, putNarrowNotice } from './notice.ts';

// ---------------------------------------------------------------------------
// 1. Context Inspector Modal
// ---------------------------------------------------------------------------

export interface ContextMessageSummary {
  /** `note`: a program began the turn by itself. */
  readonly role: 'system' | 'user' | 'assistant' | 'tool' | 'note';
  readonly label: string;
  readonly tokens: number;
}

const CONTEXT_INSPECTOR_HINTS: readonly KitHint[] = [
  ['↑↓', 'scroll'],
  ['c', 'shorten the chat'],
  ['esc', 'close'],
];

/** The first of these texts that fits, or the last one. */
const fitting = (width: number, ...texts: readonly string[]): string =>
  clipText(texts.find((text) => getDisplayWidth(text) <= width) ?? texts.at(-1) ?? '', width);

/** Measure exact visible message rows and maximum `scrollBack` for `buildContextInspectorModal`. */
export function measureContextInspectorScroll(
  messageCount: number,
  cols: number,
  rows: number,
  warnCompact: boolean,
): { readonly maxBodyRows: number; readonly maxScrollBack: number } {
  const layout = computeModalFrameLayout(cols, rows, {
    hints: CONTEXT_INSPECTOR_HINTS,
    height: fitModalPresetHeight(rows, 'tall'),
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
  /** The outside program of the chat: only the messages are counted then. */
  readonly program?: string | undefined;
  /** Missing until it is known. */
  readonly contextWindow?: number | undefined;
  readonly systemTokens: number;
  readonly toolSchemaTokens: number;
  /** What everything together takes, when that was counted; else the sum of the parts. */
  readonly usedTokens?: number | undefined;
  readonly lastRequestTokens?: number | undefined;
  readonly scrollBack?: number | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const totalMsgTokens = input.messages.reduce((a, m) => a + m.tokens, 0);
  const totalTokens = input.usedTokens ?? input.systemTokens + input.toolSchemaTokens + totalMsgTokens;
  const contextWindow = input.contextWindow ?? 0;
  const frac = contextWindow > 0 ? totalTokens / contextWindow : 0;
  const pct = frac * 100;
  const warnCompact = pct >= 80;

  const frame = beginModal(input.cols, input.rows, {
    title: 'What the Model Reads',
    sub: input.messages.length === 1 ? '1 message' : `${input.messages.length} messages`,
    cap: warnCompact ? 'warning' : 'brand',
    hints: CONTEXT_INSPECTOR_HINTS,
    height: fitModalPresetHeight(input.rows, 'tall'),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const innerW = frame.r - frame.l + 1;
  let y = frame.top;
  const meterW = Math.min(36, Math.max(10, Math.floor(innerW * 0.4)));
  if (!input.program) {
    drawMeter(frame.canvas, frame.l, y, meterW, frac, {
      fillColor: warnCompact ? tokens.warning : tokens.brand,
      gradient: !warnCompact,
    });
  }
  const total = `${totalTokens.toLocaleString()} / ${contextWindow.toLocaleString()} tokens (${pct.toFixed(1)}%)`;
  const lastRequest = input.lastRequestTokens ? ` · last request ${input.lastRequestTokens.toLocaleString()}` : '';
  const totals = input.program ? [`The messages take about ${totalMsgTokens.toLocaleString()} tokens`]
    : input.contextWindow === undefined ? ['Counting the tokens…']
    : [`Total: ${total}${lastRequest}`, `Total: ${total}`, total];
  const tools = `tools ${input.toolSchemaTokens.toLocaleString()}`;
  const rest = Math.max(0, (input.usedTokens ?? 0) - input.toolSchemaTokens).toLocaleString();
  const parts = input.program ? [`Not counted: the instructions and tools of ${input.program}`]
    : input.usedTokens !== undefined ? [`Of these: ${tools} · instructions, messages and tool output ${rest}`, `Of these: ${tools} · all the rest ${rest}`]
    : input.contextWindow === undefined ? []
    : [`Of these: instructions ${input.systemTokens.toLocaleString()} · ${tools} · messages ${totalMsgTokens.toLocaleString()}`];
  frame.canvas.put(
    input.program ? frame.l : frame.l + meterW + 2,
    y,
    fitting(Math.max(1, input.program ? innerW : innerW - meterW - 2), ...totals),
    { fg: tokens.text, bold: true },
  );
  y += 1;
  frame.canvas.put(frame.l, y, fitting(innerW, ...parts), { fg: tokens.textMuted });
  y += 1;
  if (warnCompact && y <= frame.bottom) {
    frame.canvas.put(
      frame.l,
      y,
      clipText('▲ More than 80% is used. Press C to shorten the chat.', innerW),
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
    const share = contextWindow > 0 ? (m.tokens / contextWindow) * 100 : 0;
    const heavy = share >= 10;
    listRows.push({
      mark: heavy ? '●' : undefined,
      markFg: tokens.error,
      label: `#${i + 1} [${m.role}] ${m.label}`,
      right: `${m.tokens.toLocaleString()} tokens${contextWindow > 0 ? ` (${share.toFixed(1)}%)` : ''}`,
      labelFg: heavy ? tokens.error : tokens.text,
    });
  }
  if (listRows.length === 0) {
    listRows.push({ label: 'This chat has no messages yet.', muted: true });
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

/** Below zero when what replaced the messages is longer than they were. */
const percentShorter = ({ beforeTokens, afterTokens }: Pick<CompactionHistoryEntry, 'beforeTokens' | 'afterTokens'>): number =>
  beforeTokens > 0 ? Math.round(((beforeTokens - afterTokens) / beforeTokens) * 100) : 0;

export function buildCompactionModal(input: {
  readonly entries: readonly CompactionHistoryEntry[];
  readonly problem?: string | undefined;
  readonly selectedIndex: number;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  // The row after the last one shortens the chat.
  const clamped = Math.max(0, Math.min(input.entries.length, input.selectedIndex));
  const focused = input.entries[clamped];
  const frame = beginModal(input.cols, input.rows, {
    title: 'Shortened Before',
    sub: input.entries.length === 1 ? 'once' : `${input.entries.length} times`,
    hints: [['↑↓', 'select'], ['⏎', focused ? 'bring back what was shortened' : 'shorten the chat'], ['esc', 'close']],
    height: fitModalPresetHeight(input.rows, 'standard'),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  const rows: KitRow[] = input.entries.length === 0
    ? [{ label: input.problem ? NOT_LOADED : 'This chat has not been shortened yet.', muted: true }]
    : input.entries.map((e, idx) => {
        const savingsPct = percentShorter(e);
        const gradeStr = e.qualityGrade ? `grade ${e.qualityGrade}` : '';
        return {
          mark: e.trigger === 'manual' ? '◆' : '●',
          markFg: e.trigger === 'manual' ? tokens.brand : tokens.accent,
          label: `${new Date(e.createdAt).toLocaleString(DATE_LANGUAGE, { dateStyle: 'short', timeStyle: 'short' })} · ${e.beforeMessages} → ${e.afterMessages} messages`,
          right: [savingsPct > 0 ? `-${savingsPct}%` : 'not shorter', gradeStr].filter(Boolean).join(' · '),
          rightFg: savingsPct >= 30 ? tokens.success : tokens.textMuted,
          selected: idx === clamped,
          hitId: `compaction:${idx}`,
        };
      });
  rows.push({ label: 'Shorten the chat now', selected: !focused, hitId: `compaction:${input.entries.length}` });

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.52);
    const res = drawList(frame.canvas, { rows, top: frame.top, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, frame.top, frame.r - (listX1 + 3) + 1, Math.max(6, frame.bottom - frame.top + 1));
    const problem = input.problem ? [noticeLine(input.problem, tokens), { text: '' }] : [];
    if (focused) {
      const savingsPct = Math.max(0, percentShorter(focused));
      let y = p.top;
      frame.canvas.put(p.l, y, clipText(new Date(focused.createdAt).toLocaleString(DATE_LANGUAGE), p.r - p.l + 1), { fg: tokens.text, bold: true, bg: p.bg });
      y += 1;
      frame.canvas.put(p.l, y, clipText(focused.trigger === 'manual' ? 'You shortened the chat' : 'Shortened by itself', p.r - p.l + 1), { fg: tokens.brand, bg: p.bg });
      y += 2;
      if (y <= p.bottom) {
        const mw = Math.min(20, Math.max(8, Math.floor((p.r - p.l + 1) * 0.45)));
        drawMeter(frame.canvas, p.l, y, mw, savingsPct / 100, { gradient: true });
        const [said, fg] = savingsPct > 0 ? [`${savingsPct}% shorter`, tokens.success] : ['not shorter', tokens.textMuted];
        frame.canvas.put(p.l + mw + 2, y, said, { fg, bold: true, bg: p.bg });
        y += 2;
      }
      if (y <= p.bottom) {
        insetLines(frame.canvas, p, p.l, y, [
          ...problem,
          { text: `Messages: ${focused.beforeMessages} → ${focused.afterMessages}`, style: { fg: tokens.textMuted } },
          { text: `Tokens: ${focused.beforeTokens.toLocaleString()} → ${focused.afterTokens.toLocaleString()}`, style: { fg: tokens.textMuted } },
          ...(focused.qualityGrade ? [{ text: `Quality: Grade ${focused.qualityGrade}${focused.qualityScore !== undefined ? ` (${Math.round(focused.qualityScore * 100)}%)` : ''}`, style: { fg: tokens.accent } }] : []),
        ]);
      }
    } else {
      insetLines(frame.canvas, p, p.l, p.top, [
        ...problem,
        { text: 'Shorten the chat now', style: { fg: tokens.text, bold: true } },
        { text: '' },
        { text: 'What the model reads becomes shorter when a chat has become long. You can bring back here what was shortened.', style: { fg: tokens.textMuted } },
      ]);
    }
  } else {
    drawNarrowList(frame, rows, input.problem ? putNarrowNotice(frame, frame.top, noticeLine(input.problem, tokens)) : frame.top);
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 13. Purpose-Built Two-Column Keyboard Shortcuts & Help Modal (`?` / `/help`)
// ---------------------------------------------------------------------------

interface ShortcutRow {
  /** Something is wrong with the user's own keys. It goes over all columns. */
  readonly problem?: string | undefined;
  readonly title?: string | undefined;
  /** The name of the keys, never cut. */
  readonly key?: string | undefined;
  readonly desc?: string | undefined;
}

interface ShortcutColumn {
  /** From the left edge of the window's contents. */
  readonly x: number;
  /** Where the descriptions begin, from the left edge of the column. */
  readonly descX: number;
  readonly rows: readonly ShortcutRow[];
}

const SHORTCUT_COLUMN_GAP = 4;

/**
 * Two columns where the names of the keys and their descriptions have room for that beside each other, in a window as wide
 * as they need. In a terminal too narrow even for one, each description stands below its keys.
 */
function layOutShortcuts(cols: number, rows: number, keybindings: KeybindingsManager | undefined): {
  readonly window: Pick<ModalOptions, 'width' | 'height' | 'center'>;
  readonly columns: readonly ShortcutColumn[];
} {
  const sections = buildTuiShortcutSections(keybindings);
  const widest = (secs: readonly GeneratedShortcutSection[], part: 0 | 1): number =>
    Math.max(...secs.flatMap(({ items }) => items.map((item) => getDisplayWidth(item[part]))));
  // Two cells for the edges of the keycap, and two between it and its description.
  const besideKeys = (secs: readonly GeneratedShortcutSection[]): number => widest(secs, 0) + 4;
  const widthOf = (secs: readonly GeneratedShortcutSection[]): number => besideKeys(secs) + widest(secs, 1);
  const column = (secs: readonly GeneratedShortcutSection[], x: number, room: number): ShortcutColumn => {
    const isBeside = widthOf(secs) <= room;
    const descX = isBeside ? besideKeys(secs) : 2;
    return {
      x,
      descX,
      rows: secs.flatMap(({ title, items }, i): ShortcutRow[] => [
        ...(i > 0 ? [{}] : []),
        { title },
        ...items.flatMap(([key, desc]): ShortcutRow[] => isBeside
          ? [{ key, desc }]
          : [...wrapLines(key, room - 2).map((line) => ({ key: line })), ...wrapLines(desc, room - descX).map((line) => ({ desc: line }))]),
      ]),
    };
  };
  const window = { height: fitModalPresetHeight(rows, 'tall'), center: true };
  const { innerWidth } = computeModalFrameLayout(cols, rows, window);
  const left = [sections[0]!, sections[2]!];
  const right = [sections[1]!, sections[3]!];
  const rightX = widthOf(left) + SHORTCUT_COLUMN_GAP;
  const width = rightX + widthOf(right) + 2 * MODAL_PAD_X;
  const isWider = width > innerWidth + 2 * MODAL_PAD_X;
  const columns = width > cols - 2
    ? [column(sections, 0, innerWidth)]
    : [column(left, 0, widthOf(left)), column(right, rightX, widthOf(right))];
  const problems = (keybindings?.problems() ?? []).flatMap((problem) => wrapLines(sanitizeModalInput(problem), innerWidth));
  const above: readonly ShortcutRow[] = problems.length > 0 ? [...problems.map((problem) => ({ problem })), {}] : [];
  return {
    window: columns.length > 1 && isWider ? { ...window, width } : window,
    columns: columns.map((each, i) => ({ ...each, rows: [...(i === 0 ? above : above.map(() => ({}))), ...each.rows] })),
  };
}

export function measureShortcutsModalScroll(
  cols: number,
  rows: number,
  keybindings?: KeybindingsManager | undefined,
): {
  readonly totalRows: number;
  readonly visibleRows: number;
  readonly maxScroll: number;
} {
  const { window, columns } = layOutShortcuts(cols, rows, keybindings);
  const layout = computeModalFrameLayout(cols, rows, { ...window, hints: [['↑↓/PgUp/PgDn', 'scroll'], ['esc / ?', 'close']] });
  const totalRows = Math.max(...columns.map((column) => column.rows.length));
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
  readonly keybindings?: KeybindingsManager | undefined;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const { totalRows, maxScroll: firstRowOfEnd } = measureShortcutsModalScroll(input.cols, input.rows, input.keybindings);
  const { window, columns } = layOutShortcuts(input.cols, input.rows, input.keybindings);

  const frame = beginModal(input.cols, input.rows, {
    ...window,
    title: 'Keys',
    sub: `change them in ${input.keybindings?.filePath ? collapseHome(input.keybindings.filePath) : 'keybindings.json'}`,
    hints: firstRowOfEnd > 0 ? [['↑↓/PgUp/PgDn', 'scroll'], ['esc / ?', 'close']] : [['esc / ?', 'close']],
    tokens,
    isLight: input.isLight,
  });

  const innerW = frame.r - frame.l + 1;
  const visibleRows = Math.max(1, frame.bottom - frame.top + 1);
  const maxScroll = Math.max(0, totalRows - visibleRows);
  const offset = Math.max(0, Math.min(maxScroll, input.scrollOffset ?? 0));
  frame.hintRight = scrollCountText(offset, Math.max(0, totalRows - offset - visibleRows));

  for (const column of columns) {
    const x = frame.l + column.x;
    column.rows.slice(offset, offset + visibleRows).forEach(({ problem, title, key, desc }, i) => {
      const y = frame.top + i;
      if (y > frame.bottom) return;
      if (problem !== undefined) frame.canvas.put(x, y, problem, { fg: tokens.error, bold: true });
      if (title !== undefined) {
        frame.canvas.gradFg(x, y, '✦', tokens.brand, tokens.brandEnd);
        frame.canvas.put(x + 2, y, clipText(title.toLowerCase(), innerW - column.x - 2), { fg: tokens.accent, bold: true });
      }
      if (key !== undefined) drawKeycap(frame.canvas, x, y, key);
      if (desc !== undefined) frame.canvas.put(x + column.descX, y, desc, { fg: tokens.textMuted });
    });
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 18. Reusable Two-Column Resource Inspector Modal (`/memory`, `/skills`, `/schedules`, etc.)
// ---------------------------------------------------------------------------

export interface ListedWorkflow {
  readonly id: string;
  readonly name: string;
  readonly projectId?: string | undefined;
  readonly steps: ReadonlyArray<{ readonly id: string; readonly name: string; readonly kind?: string | undefined; readonly prompt: string }>;
}

export interface ResourceInspectorItem {
  readonly id: string;
  /** The folder of the project a skill is for; empty for all. */
  readonly project?: string | undefined;
  /** Where a skill lies that isn't kept in GoodVibes. */
  readonly file?: string | undefined;
  readonly label: string;
  readonly desc?: string | undefined;
  /** How its text begins, beside the label in the list. It isn't repeated where the text itself stands. */
  readonly beginning?: string | undefined;
  readonly right?: string | undefined;
  readonly status?: 'ok' | 'off' | 'warn' | undefined;
  /** The messaging channel it stands for. */
  readonly channel?: MessagingChannel | undefined;
  /** Not an entry, but the way to search for the typed text. */
  readonly isSearch?: boolean | undefined;
  /** Not an entry, but the way to make one. */
  readonly isNew?: boolean | undefined;
  readonly schedule?: ScheduleList['schedules'][number] | undefined;
  readonly hook?: ListedHook | undefined;
  readonly workflow?: ListedWorkflow | undefined;
  readonly template?: SavedTemplate | undefined;
  readonly contract?: ChangeableContract | undefined;
  /** Not an entry, but a hook that runs right now. */
  readonly isRunning?: boolean | undefined;
  /** Not an entry, but something to read. */
  readonly isNote?: boolean | undefined;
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

export interface ResourceInspectorView {
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly emptyMessage: string;
  readonly items: readonly ResourceInspectorItem[];
  readonly query: string;
  /** What stands in the list, when it is more than the items filtered by the typed text. */
  readonly shown?: readonly ResourceInspectorItem[] | undefined;
  /** How many a search found. */
  readonly foundCount?: number | undefined;
  readonly selectedIndex: number;
  /** The selected item is open to be read whole, from this row on. */
  readonly readFrom?: number | undefined;
  readonly primaryHint?: string | undefined;
  readonly deleteHint?: string | undefined;
  readonly statusNotice?: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}

type OpenItemView = Pick<ResourceInspectorView, 'primaryHint' | 'deleteHint' | 'statusNotice' | 'cols' | 'rows'>;

const openItemHints = (view: OpenItemView): readonly KitHint[] => [
  ['↑↓', 'scroll'],
  ...(view.primaryHint ? [['⏎', view.primaryHint] as KitHint] : []),
  ...(view.deleteHint ? [['ctrl+d', view.deleteHint] as KitHint] : []),
  ['esc', 'back'],
];

/** The rows of an open item, and how many of them there is room for. */
function openItemParts(item: ResourceInspectorItem, view: OpenItemView) {
  const layout = computeModalFrameLayout(view.cols, view.rows, { hints: openItemHints(view), height: fitModalPresetHeight(view.rows, 'tall'), center: true });
  const width = layout.innerWidth;
  const notices = view.statusNotice ? firstLines(sanitizeModalInput(view.statusNotice), width, 5) : [];
  const name = wrapAnsiLine(sanitizeModalInput(item.label), width);
  const desc = item.desc ? wrapAnsiLine(sanitizeModalInput(item.desc), width) : [];
  const lines = [...name, ...desc, '', ...textRows(item, item.detailLines.join('\n'), width)];
  const room = Math.max(1, layout.bottom - layout.top + 1 - (notices.length > 0 ? notices.length + 1 : 0));
  return { notices, lines, nameRows: name.length, descRows: desc.length, room, maxScroll: Math.max(0, lines.length - room) };
}

export function maxOpenItemScroll(item: ResourceInspectorItem, view: OpenItemView): number {
  return openItemParts(item, view).maxScroll;
}

function buildOpenItem(item: ResourceInspectorItem, view: ResourceInspectorView, readFrom: number): SurfaceLayer {
  const tokens = resolveKitTokens(view.tokens, view.isLight);
  const { notices, lines, nameRows, descRows, room, maxScroll } = openItemParts(item, view);
  const frame = beginModal(view.cols, view.rows, {
    title: view.title,
    hints: openItemHints(view),
    height: fitModalPresetHeight(view.rows, 'tall'),
    center: true,
    tokens,
    isLight: view.isLight,
  });
  let y = frame.top;
  const { style: noticeStyle } = noticeLine(view.statusNotice ?? '', tokens);
  for (const line of notices) {
    frame.canvas.put(frame.l, y, line, noticeStyle);
    y += 1;
  }
  if (notices.length > 0) y += 1;
  const from = Math.max(0, Math.min(readFrom, maxScroll));
  lines.slice(from, from + room).forEach((line, index) => {
    const row = from + index;
    const style = row < nameRows ? { fg: tokens.text, bold: true } : { fg: row < nameRows + descRows ? tokens.brand : tokens.text };
    frame.canvas.put(frame.l, y + index, line, style);
  });
  frame.hintRight = scrollCountText(from, maxScroll - from);
  // Nothing to click, but what a key means.
  frame.canvas.hitTargets.push({ id: 'insp-item', x: frame.l, y: frame.top, width: 0, height: 0, what: idOf(item), isSelected: true });
  return finishModal(frame);
}

const idOf = ({ project = '', id }: ResourceInspectorItem): string => `${project} ${id}`;

export function buildResourceInspectorModal(input: ResourceInspectorView): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const filtered = input.shown ?? filterInspectorItems(input.items, input.query);
  const entries = filtered.filter((item) => !item.isSearch && !item.isNew && !item.isRunning && !item.isNote).length;
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];
  if (focused && input.readFrom !== undefined) return buildOpenItem(focused, focused.isNote ? { ...input, primaryHint: undefined, deleteHint: undefined } : input, input.readFrom);

  const rows: KitRow[] = filtered.map((item, idx) => ({
    mark: item.status === 'ok' ? '●' : item.status === 'warn' ? '!' : item.status === 'off' ? '○' : '·',
    markFg: item.status === 'ok' ? tokens.success : item.status === 'warn' ? tokens.warning : tokens.textFaint,
    label: item.label,
    desc: item.desc ?? item.beginning,
    right: item.right,
    muted: item.status === 'off',
    selected: idx === clamped,
    hitId: `insp:${idx}`,
    of: idOf(item),
  }));

  const hints: KitHint[] = [
    ['↑↓', 'move'],
    ...(focused?.isSearch ? [['⏎', 'search'] as KitHint] : focused?.isNew || focused?.isRunning ? [['⏎', 'choose'] as KitHint] : focused?.isNote ? [['⏎', 'open'] as KitHint] : [
      ...(input.primaryHint ? [['⏎', input.primaryHint] as KitHint] : []),
      ...(focused ? [[input.primaryHint ? '→' : '⏎', 'open'] as KitHint] : []),
      ...(input.deleteHint ? [['ctrl+d', input.deleteHint] as KitHint] : []),
    ]),
    ['ctrl+r', 'refresh'],
    ['esc', 'close'],
  ];

  const count = input.items.filter((item) => !item.isNote).length;
  const frame = beginModal(input.cols, input.rows, {
    title: input.title,
    sub: input.subtitle ?? `${count} item${count === 1 ? '' : 's'}`,
    hints,
    height: fitModalPresetHeight(input.rows, 'tall'),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  searchRow(frame, frame.top, input.query, `Search ${input.title.toLowerCase()}`, input.foundCount === undefined ? `${entries} shown` : `${input.foundCount} found`);
  const bodyTop = frame.top + 2;
  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  const listX1 = twoCol ? frame.l + Math.floor((frame.r - frame.l + 1) * 0.54) : frame.r;
  if (filtered.every((item) => item.isNew)) {
    const nothing = input.query && input.items.length > 0 ? `Nothing matches "${input.query}".` : input.emptyMessage;
    rows.unshift(...wrapLines(nothing, Math.max(1, listX1 - frame.l - 3)).map((label) => ({ label, muted: true })));
  }
  if (twoCol) {
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(3, frame.bottom - bodyTop + 1));
    const lines: InsetLine[] = [
      ...(input.statusNotice ? [noticeLine(input.statusNotice, tokens), { text: '' }] : []),
      ...(focused
        ? [
            { text: focused.label, style: { fg: tokens.text, bold: true } },
            ...(focused.desc ? [{ text: focused.desc, style: { fg: tokens.brand } }] : []),
            { text: '' },
            ...focused.detailLines.map((line) => ({ text: line, style: { fg: tokens.textMuted } })),
          ]
        : []),
    ];
    insetLines(frame.canvas, p, p.l, p.top, lines);
    if (focused && !focused.isSearch && !focused.isNew) frame.canvas.hitTargets.push({ id: 'insp-open', x: p.x, y: p.y, width: p.w, height: p.h });
  } else {
    drawNarrowList(frame, rows, input.statusNotice ? putNarrowNotice(frame, bodyTop, noticeLine(input.statusNotice, tokens)) : bodyTop);
  }
  return finishModal(frame);
}
