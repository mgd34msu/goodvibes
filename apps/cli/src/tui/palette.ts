import { createInterface, emitKeypressEvents } from 'node:readline';
import { firstChars } from '@goodvibes/contracts';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import { getTerminalWidth } from './renderer.ts';
import { ansiBold, ansiWrap, resolveTuiTheme, type TuiThemePalette } from './themes.ts';
import { deleteLastCodePoint, getDisplayWidth, truncateDisplay } from './width.ts';

export interface PickerItem {
  readonly id: string;
  readonly label: string;
  readonly category?: string | undefined;
  readonly detail?: string | undefined;
  /** What is searched where the label is only the beginning of it, in small letters. */
  readonly wholeSmall?: string | undefined;
}

/** Any few letters are somewhere in a longer text, in any order. */
const MAX_SCATTERED_CHARS = 1_000;

/** Case-insensitive subsequence/substring score for instant fuzzy filtering in TUI modals. */
export const fuzzyScore = (query: string, text: string): number => scoreOfSmall(query.trim().toLowerCase(), text.toLowerCase());

function scoreOfSmall(q: string, t: string): number {
  if (!q) return 1;
  const idx = t.indexOf(q);
  if (idx === 0) return 100;
  if (idx > 0) return 75 - Math.min(idx, 30);
  if (t.length > MAX_SCATTERED_CHARS) return 0;
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti += 1) {
    if (t[ti] === q[qi]) qi += 1;
  }
  return qi === q.length ? 30 : 0;
}

/** Labels in small letters. Every key looks through all of them. */
const smallLabels = new WeakMap<PickerItem, string>();
const smallLabelOf = (item: PickerItem): string => {
  const known = item.wholeSmall ?? smallLabels.get(item);
  if (known !== undefined) return known;
  const small = item.label.toLowerCase();
  smallLabels.set(item, small);
  return small;
};

/** What of a label can be on a row. */
export const shownLabel = (item: PickerItem): string => sanitizeDisplayText(firstChars(item.label, 1_000));

export function filterPickerItems(items: readonly PickerItem[], query: string): PickerItem[] {
  const q = query.trim();
  if (!q) return [...items];
  const qLower = q.toLowerCase();
  return items
    .map((item) => {
      const labelScore = scoreOfSmall(qLower, smallLabelOf(item));
      const idScore = fuzzyScore(q, item.id);
      const catScore = item.category?.toLowerCase().includes(qLower) ? 55 : 0;
      const detailScore = item.detail?.toLowerCase().includes(qLower) ? 45 : 0;
      return { item, score: Math.max(labelScore, idScore, catScore, detailScore) };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.item);
}

/** Where the focused item is once the list was read again. */
export function indexInNewItems(items: readonly PickerItem[], query: string, index: number, next: readonly PickerItem[]): number {
  const focused = filterPickerItems(items, query)[index]?.id;
  return Math.max(0, filterPickerItems(next, query).findIndex(({ id }) => id === focused));
}

export function renderInteractivePickerLines(input: {
  readonly title: string;
  readonly placeholder?: string | undefined;
  readonly query: string;
  readonly items: readonly PickerItem[];
  readonly filtered: readonly PickerItem[];
  readonly visible: readonly PickerItem[];
  readonly start: number;
  readonly cursor: number;
  readonly width: number;
  readonly theme: TuiThemePalette;
}): string[] {
  const { width, theme, filtered, visible, start, cursor } = input;
  const colorOn = Boolean(theme.accent);
  const maxContent = Math.max(12, width - 4);
  const lines: string[] = [];
  const safeTitle = truncateDisplay(sanitizeDisplayText(input.title), Math.max(8, width - 8));
  const head = `─ ${safeTitle} `;
  const headWidth = getDisplayWidth(head);
  lines.push(ansiWrap(theme.accent, `┌${head}${'─'.repeat(Math.max(4, width - headWidth - 2))}┐`));
  const queryBudget = Math.max(8, maxContent - 10);
  const cleanQuery = stripAllAnsi(input.query).replace(/[\r\n]+/g, ' ');
  const shownQuery = getDisplayWidth(cleanQuery) > queryBudget ? truncateDisplay(cleanQuery, queryBudget) : cleanQuery;
  const shownPlaceholder = truncateDisplay(sanitizeDisplayText(input.placeholder ?? 'Type to filter...'), queryBudget);
  const searchLine = cleanQuery
    ? `│ Filter: ${ansiBold(shownQuery, colorOn)}▌`
    : `│ Filter: ${ansiWrap(theme.muted, shownPlaceholder)}`;
  lines.push(searchLine);
  lines.push(ansiWrap(theme.border, `├${'─'.repeat(Math.max(4, width - 2))}┤`));
  if (visible.length === 0) {
    lines.push(`│ ${ansiWrap(theme.muted, '(no matching items)')}`);
  } else {
    visible.forEach((item, i) => {
      const active = start + i === cursor;
      const prefix = active ? ansiWrap(theme.accent, '▸ ') : '  ';
      const safeCat = item.category ? sanitizeDisplayText(item.category) : '';
      const catPlain = safeCat ? `[${safeCat}] ` : '';
      const budgetAfterPrefix = Math.max(6, maxContent - 2);
      const catClamped = catPlain ? truncateDisplay(catPlain, Math.max(4, Math.floor(budgetAfterPrefix * 0.3))) : '';
      const catWidth = getDisplayWidth(catClamped);
      const budgetForLabelAndDet = Math.max(4, budgetAfterPrefix - catWidth);
      const labelPlain = truncateDisplay(shownLabel(item), budgetForLabelAndDet);
      const labelWidth = getDisplayWidth(labelPlain);
      const remainingForDet = budgetForLabelAndDet - labelWidth - 3;
      const safeDetail = item.detail ? sanitizeDisplayText(item.detail) : '';
      const detPlain = safeDetail && remainingForDet >= 4
        ? ` — ${truncateDisplay(safeDetail, remainingForDet)}`
        : '';
      const cat = catClamped ? ansiWrap(theme.muted, catClamped) : '';
      const det = detPlain ? ansiWrap(theme.muted, detPlain) : '';
      const label = active ? ansiBold(labelPlain, colorOn) : labelPlain;
      lines.push(`│ ${prefix}${cat}${label}${det}`);
    });
  }
  lines.push(ansiWrap(theme.border, `├${'─'.repeat(Math.max(4, width - 2))}┤`));
  const footerPlain = truncateDisplay(`↑↓ Move · Enter Select · Esc Cancel · ${filtered.length}/${input.items.length}`, maxContent);
  lines.push(`│ ${ansiWrap(theme.muted, footerPlain)}`);
  lines.push(ansiWrap(theme.accent, `└${'─'.repeat(Math.max(4, width - 2))}┘`));
  return lines;
}

/**
 * Crisp, zero-chord interactive TUI modal picker (`Ctrl+K` Command Palette, `Ctrl+R` History Search,
 * Sessions, Models, Themes, Modules). Type to filter, ↑/↓ move, Enter selects, Esc cancels.
 */
export async function runInteractivePicker(options: {
  readonly title: string;
  readonly items: readonly PickerItem[];
  /** The same items with more to search in, once that is read. */
  readonly later?: Promise<readonly PickerItem[]> | undefined;
  /** What is said instead of an empty list. */
  readonly whenEmpty?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly theme?: TuiThemePalette | undefined;
  readonly out: (s: string) => void;
  readonly accessible?: boolean | undefined;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly readLine?: (() => Promise<string | null>) | undefined;
  readonly onAbort?: (() => void) | undefined;
}): Promise<PickerItem | null> {
  const effectiveAccessible = Boolean(options.accessible || process.env['TERM'] === 'dumb');
  if (options.items.length === 0) {
    options.out(`${options.whenEmpty ?? 'There is nothing to choose from.'}\n`);
    return null;
  }
  if (effectiveAccessible) {
    if (!options.readLine && !options.stdin && (!process.stdin.isTTY || !process.stdout.isTTY)) {
      return null;
    }
    // Linear append-only numbered picker with zero ANSI cursor-up overwrites for screen readers
    options.out(`${sanitizeDisplayText(options.title)}\n`);
    const shown = options.items.slice(0, 25);
    shown.forEach((item, idx) => {
      const cat = item.category ? `[${sanitizeDisplayText(item.category)}] ` : '';
      const det = item.detail ? ` - ${sanitizeDisplayText(item.detail)}` : '';
      options.out(`  ${idx + 1}. ${cat}${shownLabel(item)}${det}\n`);
    });
    if (options.items.length > shown.length) {
      options.out(`  (... showing ${shown.length} of ${options.items.length} items — type filter text to match any item)\n`);
    }
    options.out('Enter number or filter text (blank to cancel): ');
    const resolveAccessibleSelection = async (line: string | null): Promise<PickerItem | null> => {
      if (line === null) return null;
      const trimmed = line.trim();
      if (!trimmed) return null;
      const num = Number.parseInt(trimmed, 10);
      if (/^\d+$/.test(trimmed) && num >= 1 && num <= shown.length) {
        return shown[num - 1] ?? null;
      }
      const [hit] = filterPickerItems(await (options.later ?? options.items), trimmed);
      if (!hit) options.out(`Nothing matches "${sanitizeDisplayText(trimmed)}".\n`);
      return hit ?? null;
    };
    if (options.readLine) {
      const line = await options.readLine();
      return resolveAccessibleSelection(line);
    }
    return new Promise<PickerItem | null>((resolvePicker) => {
      const rl = createInterface({ input: options.stdin ?? process.stdin, terminal: false });
      let settled = false;
      const finish = (choice: PickerItem | null): void => {
        if (settled) return;
        settled = true;
        process.off('SIGINT', onAbort);
        process.off('SIGTERM', onAbort);
        rl.off('line', onLine);
        rl.off('close', onClose);
        try { rl.close(); } catch { /* ignore */ }
        resolvePicker(choice);
      };
      const onLine = (line: string): void => {
        // The input may end with this line.
        rl.off('close', onClose);
        void resolveAccessibleSelection(line).then(finish);
      };
      const onClose = (): void => {
        finish(null);
      };
      const onAbort = (): void => {
        if (settled) return;
        options.onAbort?.();
        finish(null);
      };
      rl.once('line', onLine);
      rl.once('close', onClose);
      process.once('SIGINT', onAbort);
      process.once('SIGTERM', onAbort);
    });
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const theme = options.theme ?? resolveTuiTheme();
  let { items } = options;
  let query = '';
  let cursor = 0;
  const maxVisible = 10;
  let width = getTerminalWidth();
  let renderedLines = 0;

  const render = (): void => {
    width = getTerminalWidth();
    const filtered = filterPickerItems(items, query);
    if (cursor >= filtered.length) cursor = Math.max(0, filtered.length - 1);
    const start = Math.max(0, Math.min(cursor - Math.floor(maxVisible / 2), Math.max(0, filtered.length - maxVisible)));
    const visible = filtered.slice(start, start + maxVisible);

    const lines = renderInteractivePickerLines({
      title: options.title,
      placeholder: options.placeholder,
      query,
      items,
      filtered,
      visible,
      start,
      cursor,
      width,
      theme,
    });

    if (renderedLines > 0) {
      options.out(`\x1b[${renderedLines}A\x1b[J`);
    }
    options.out(`${lines.join('\n')}\n`);
    renderedLines = lines.length;
  };

  return new Promise<PickerItem | null>((resolvePicker) => {
    const stdin = process.stdin;
    const prevRaw = stdin.isRaw;
    let settled = false;
    try { stdin.setRawMode(true); } catch { /* ignore */ }
    emitKeypressEvents(stdin);
    stdin.resume();

    const onResize = (): void => {
      if (settled) return;
      try { render(); } catch { /* ignore */ }
    };

    const onExitRestore = (): void => {
      if (!settled) {
        try { stdin.setRawMode(Boolean(prevRaw)); } catch { /* ignore */ }
      }
    };

    const finish = (choice: PickerItem | null): void => {
      if (settled) return;
      settled = true;
      stdin.off('keypress', onKey);
      stdin.off('end', onEnd);
      stdin.off('close', onEnd);
      process.off('SIGINT', onAbort);
      process.off('SIGTERM', onAbort);
      process.off('SIGHUP', onAbort);
      process.off('exit', onExitRestore);
      process.stdout.off('resize', onResize);
      try { stdin.setRawMode(Boolean(prevRaw)); } catch { /* ignore */ }
      if (renderedLines > 0) {
        try { options.out(`\x1b[${renderedLines}A\x1b[J`); } catch { /* ignore */ }
      }
      resolvePicker(choice);
    };

    const onEnd = (): void => { finish(null); };
    const onAbort = (): void => {
      if (settled) return;
      options.onAbort?.();
      finish(null);
    };

    const onKey = (str: string, key?: { name?: string; ctrl?: boolean; meta?: boolean }): void => {
      try {
        const filtered = filterPickerItems(items, query);
        if ((key?.ctrl && key.name === 'c') || str === '\x03') {
          if (!settled) options.onAbort?.();
          finish(null);
          return;
        }
        if (key?.name === 'escape') {
          finish(null);
          return;
        }
        if (key?.name === 'return' || key?.name === 'enter') {
          finish(filtered[cursor] ?? null);
          return;
        }
        if (key?.name === 'down' || (key?.ctrl && key.name === 'n')) {
          if (filtered.length > 0) cursor = (cursor + 1) % filtered.length;
          render();
          return;
        }
        if (key?.name === 'up' || (key?.ctrl && key.name === 'p')) {
          if (filtered.length > 0) cursor = (cursor - 1 + filtered.length) % filtered.length;
          render();
          return;
        }
        if (key?.name === 'home' || key?.name === 'end') {
          cursor = key.name === 'home' ? 0 : Math.max(0, filtered.length - 1);
          render();
          return;
        }
        if (key?.name === 'backspace') {
          query = deleteLastCodePoint(query);
          cursor = 0;
          render();
          return;
        }
        if (str && !key?.ctrl && !key?.meta && str >= ' ' && str !== '\x7f') {
          query += str;
          cursor = 0;
          render();
        }
      } catch {
        finish(null);
      }
    };

    stdin.on('keypress', onKey);
    stdin.once('end', onEnd);
    stdin.once('close', onEnd);
    process.once('SIGINT', onAbort);
    process.once('SIGTERM', onAbort);
    process.once('SIGHUP', onAbort);
    process.once('exit', onExitRestore);
    process.stdout.on('resize', onResize);
    try {
      render();
    } catch {
      finish(null);
    }
    void options.later?.then((read) => {
      if (settled) return;
      cursor = indexInNewItems(items, query, cursor, read);
      items = read;
      onResize();
    });
  });
}
