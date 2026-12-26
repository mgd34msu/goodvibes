/** What several screens of pages of the terminal app have in common. */
import { copyNotice } from './modals/notice.ts';
import type { Row, View } from './pages.ts';
import { copyToClipboard } from './selection-clipboard.ts';
import type { TuiSessionState } from './tui-state.ts';

/** Rows that belong together, with what they are above the first one. */
export const headed = (heading: string, rows: readonly Row<unknown>[]): Row<unknown>[] => rows.map((row, at) => (at === 0 ? { ...row, heading } : row));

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

/** Copies a text and says whether it worked. */
export function copyText({ writeStdout, cwd }: TuiSessionState, text: string, what: string, say: (notice: string) => void): void {
  void copyToClipboard(text, { writeTerminal: writeStdout, cwd })
    .catch(() => 'failed' as const)
    .then((outcome) => say(copyNotice(outcome, what)));
}
