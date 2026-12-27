/** What several screens of pages of the terminal app have in common. */
import { openWithDesktop } from './full-table.ts';
import { copyNotice, doneNotice, failedNotice } from './modals/notice.ts';
import type { Row, View } from './pages.ts';
import { copyToClipboard } from './selection-clipboard.ts';
import type { TuiSessionState } from './tui-state.ts';

/** Rows that belong together, with what they are above the first one. */
export const headed = (heading: string, rows: readonly Row<unknown>[]): Row<unknown>[] => rows.map((row, at) => (at === 0 ? { ...row, heading } : row));

/** The rows of a list. They are kept, because making thousands of them would hold up every key press. */
export class KeptRows<T extends object> {
  private madeAs = '';
  private rows = new WeakMap<T, Row<unknown>>();

  /** @param as All that `make` looks at besides the entry, such as the day. */
  of(entries: readonly T[], as: string, make: (entry: T) => Row<unknown>): readonly Row<unknown>[] {
    if (this.madeAs !== as) {
      this.madeAs = as;
      this.rows = new WeakMap();
    }
    const { rows } = this;
    return entries.map((entry) => {
      const row = rows.get(entry) ?? make(entry);
      rows.set(entry, row);
      return row;
    });
  }
}

/** The page before something that can't simply be taken back. */
export function askFirst({ title, about, label, back, act }: {
  readonly title: string;
  readonly about: string;
  readonly label: string;
  readonly back: () => void;
  readonly act: () => void;
}): View<unknown> {
  return {
    title,
    lines: [{ text: about }],
    rows: [
      { id: 'keep', label: 'Leave it as it is', run: back },
      { id: 'do', label, isDanger: true, decides: true, run: act },
    ],
  };
}

/** The page of a part of GoodVibes that is switched off. */
export const switchedOff = (about: string, run: () => void): View<unknown> => ({
  title: '',
  lines: [{ text: about }],
  rows: [{ id: 'on', label: 'Switch it on', decides: true, run }],
});

/** Opens a page of the web and says whether that worked. */
export function openInBrowser({ deps, cwd }: TuiSessionState, url: string, say: (notice: string) => void): void {
  const isOpen = /^https?:\/\//i.test(url) && (deps.openFile?.(url) ?? openWithDesktop(url, cwd));
  say(isOpen ? doneNotice('It opens in the browser') : failedNotice(`No browser could be opened. The address is ${url}`));
}

/** Copies a text and says whether it worked. */
export function copyText({ writeStdout, cwd }: TuiSessionState, text: string, what: string, say: (notice: string) => void): void {
  void copyToClipboard(text, { writeTerminal: writeStdout, cwd })
    .catch(() => 'failed' as const)
    .then((outcome) => say(copyNotice(outcome, what)));
}
