import { createInterface, emitKeypressEvents } from 'node:readline';
import { sanitizeTerminalPlainText } from './accessible.ts';
import { getTerminalWidth } from './renderer.ts';
import { ansiBold, ansiWrap, resolveTuiTheme, type TuiThemePalette } from './themes.ts';

export interface PickerItem {
  readonly id: string;
  readonly label: string;
  readonly category?: string | undefined;
  readonly detail?: string | undefined;
}

/** Case-insensitive subsequence/substring score for instant fuzzy filtering in TUI modals. */
export function fuzzyScore(query: string, text: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = text.toLowerCase();
  const idx = t.indexOf(q);
  if (idx === 0) return 100;
  if (idx > 0) return 75 - Math.min(idx, 30);
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti += 1) {
    if (t[ti] === q[qi]) qi += 1;
  }
  return qi === q.length ? 30 : 0;
}

export function filterPickerItems(items: readonly PickerItem[], query: string): PickerItem[] {
  const q = query.trim();
  if (!q) return [...items];
  return items
    .map((item) => {
      const hay = `${item.label} ${item.category ?? ''} ${item.detail ?? ''} ${item.id}`;
      return { item, score: fuzzyScore(q, hay) };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.item);
}

/**
 * Crisp, zero-chord interactive TUI modal picker (`Ctrl+K` Command Palette, `Ctrl+R` History Search,
 * Sessions, Models, Themes, Modules). Type to filter, ↑/↓ move, Enter selects, Esc cancels.
 */
export async function runInteractivePicker(options: {
  readonly title: string;
  readonly items: readonly PickerItem[];
  readonly placeholder?: string | undefined;
  readonly theme?: TuiThemePalette | undefined;
  readonly out: (s: string) => void;
  readonly accessible?: boolean | undefined;
}): Promise<PickerItem | null> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  if (options.accessible) {
    // Linear append-only numbered picker with zero ANSI cursor-up overwrites for screen readers
    options.out(`${sanitizeTerminalPlainText(options.title)}\n`);
    const shown = options.items.slice(0, 25);
    shown.forEach((item, idx) => {
      const cat = item.category ? `[${sanitizeTerminalPlainText(item.category)}] ` : '';
      const det = item.detail ? ` - ${sanitizeTerminalPlainText(item.detail)}` : '';
      options.out(`  ${idx + 1}. ${cat}${sanitizeTerminalPlainText(item.label)}${det}\n`);
    });
    options.out('Enter number or filter text (blank to cancel): ');
    return new Promise<PickerItem | null>((resolvePicker) => {
      const rl = createInterface({ input: process.stdin });
      rl.once('line', (line) => {
        rl.close();
        const trimmed = line.trim();
        if (!trimmed) { resolvePicker(null); return; }
        const num = Number.parseInt(trimmed, 10);
        if (/^\d+$/.test(trimmed) && num >= 1 && num <= shown.length) {
          resolvePicker(shown[num - 1] ?? null);
          return;
        }
        const hits = filterPickerItems(options.items, trimmed);
        resolvePicker(hits[0] ?? null);
      });
      rl.once('close', () => { resolvePicker(null); });
    });
  }
  const theme = options.theme ?? resolveTuiTheme();
  const colorOn = Boolean(theme.accent);
  let query = '';
  let cursor = 0;
  const maxVisible = 10;
  let width = getTerminalWidth();
  let renderedLines = 0;

  const render = (): void => {
    width = getTerminalWidth();
    const maxContent = Math.max(12, width - 4);
    const filtered = filterPickerItems(options.items, query);
    if (cursor >= filtered.length) cursor = Math.max(0, filtered.length - 1);
    const start = Math.max(0, Math.min(cursor - Math.floor(maxVisible / 2), Math.max(0, filtered.length - maxVisible)));
    const visible = filtered.slice(start, start + maxVisible);

    const lines: string[] = [];
    const head = `─ ${options.title.slice(0, Math.max(8, width - 8))} `;
    lines.push(ansiWrap(theme.accent, `┌${head}${'─'.repeat(Math.max(4, width - head.length - 2))}┐`));
    const shownQuery = query.slice(-Math.max(8, maxContent - 10));
    const shownPlaceholder = (options.placeholder ?? 'Type to filter...').slice(0, Math.max(8, maxContent - 10));
    const searchLine = query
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
        const catPlain = item.category ? `[${item.category}] ` : '';
        const budgetAfterPrefix = Math.max(6, maxContent - 2);
        const catClamped = catPlain.slice(0, Math.floor(budgetAfterPrefix * 0.3));
        const budgetForLabelAndDet = Math.max(4, budgetAfterPrefix - catClamped.length);
        const labelPlain = item.label.replace(/[\r\n]+/g, ' ').slice(0, budgetForLabelAndDet);
        const remainingForDet = budgetForLabelAndDet - labelPlain.length - 3;
        const detPlain = item.detail && remainingForDet >= 4
          ? ` — ${item.detail.replace(/[\r\n]+/g, ' ').slice(0, remainingForDet)}`
          : '';
        const cat = catClamped ? ansiWrap(theme.muted, catClamped) : '';
        const det = detPlain ? ansiWrap(theme.muted, detPlain) : '';
        const label = active ? ansiBold(labelPlain, colorOn) : labelPlain;
        lines.push(`│ ${prefix}${cat}${label}${det}`);
      });
    }
    lines.push(ansiWrap(theme.border, `├${'─'.repeat(Math.max(4, width - 2))}┤`));
    const footerPlain = `↑↓ Move · Enter Select · Esc Cancel · ${filtered.length}/${options.items.length}`.slice(0, maxContent);
    lines.push(`│ ${ansiWrap(theme.muted, footerPlain)}`);
    lines.push(ansiWrap(theme.accent, `└${'─'.repeat(Math.max(4, width - 2))}┘`));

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

    const finish = (choice: PickerItem | null): void => {
      if (settled) return;
      settled = true;
      stdin.off('keypress', onKey);
      stdin.off('end', onAbort);
      stdin.off('close', onAbort);
      process.off('SIGTERM', onAbort);
      process.stdout.off('resize', onResize);
      try { stdin.setRawMode(Boolean(prevRaw)); } catch { /* ignore */ }
      if (renderedLines > 0) {
        try { options.out(`\x1b[${renderedLines}A\x1b[J`); } catch { /* ignore */ }
      }
      resolvePicker(choice);
    };

    const onAbort = (): void => { finish(null); };

    const onKey = (str: string, key?: { name?: string; ctrl?: boolean; meta?: boolean }): void => {
      try {
        const filtered = filterPickerItems(options.items, query);
        if (key?.name === 'escape' || (key?.ctrl && key.name === 'c')) {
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
        if (key?.name === 'backspace') {
          query = query.slice(0, -1);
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
    stdin.once('end', onAbort);
    stdin.once('close', onAbort);
    process.once('SIGTERM', onAbort);
    process.stdout.on('resize', onResize);
    try {
      render();
    } catch {
      finish(null);
    }
  });
}
