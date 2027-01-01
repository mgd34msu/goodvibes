/** What several screens of pages of the terminal app have in common. */
import { keyFieldHelp, type AccessField } from '@goodvibes/client-runtime';
import { typedSecret } from '@goodvibes/contracts';
import { openWithDesktop } from './table-export.ts';
import { copyNotice, doneNotice, failedNotice } from './modals/notice.ts';
import type { Field, Row, View } from './pages.ts';
import { copyToClipboard } from './selection-clipboard.ts';
import type { TuiSessionState } from './tui-state.ts';

/** More than fits into a row of the widest window. */
export const ROW_CHARS = 200;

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

/** The rows of a page to choose from that have what is typed in them. */
export function foundRows(rows: readonly Row<unknown>[], typed: string): readonly Row<unknown>[] {
  const query = typed.trim().toLowerCase();
  return query ? rows.filter(({ label, detail }) => `${label.replace(/_/g, ' ')} ${label} ${detail ?? ''}`.toLowerCase().includes(query)) : rows;
}

/** The page that chooses the project something runs in. */
export function projectPage({ projects, chosenId, search, choose }: {
  readonly projects: ReadonlyArray<{ readonly id: string; readonly name: string; readonly path: string }>;
  readonly chosenId: string | undefined;
  readonly search: string;
  readonly choose: (projectId: string | undefined) => void;
}): View<unknown> {
  const row = (id: string | undefined, label: string, detail?: string): Row<unknown> => ({
    id: id ?? 'last',
    label,
    detail,
    ...(id === chosenId ? { right: '✓' } : {}),
    run: () => choose(id),
  });
  return {
    title: 'Project it runs in',
    lines: [],
    search,
    rows: foundRows([row(undefined, 'The project used last'), ...projects.map(({ id, name, path }) => row(id, name, path))], search),
  };
}

/** The page of a part of GoodVibes that is switched off. */
export const switchedOff = (about: string, run: () => void): View<unknown> => ({
  title: '',
  lines: [{ text: about }],
  rows: [{ id: 'on', label: 'Switch it on', decides: true, run }],
});

/** The fields of a sign-in. What is stored already is not shown, and a field that is left empty changes nothing. */
export const signInRows = (
  fields: readonly AccessField[],
  { typed, inEnvironment, field, fill }: {
    readonly typed: Readonly<Record<string, string>>;
    /** The keys that are taken from the environment GoodVibes was started with. */
    readonly inEnvironment: readonly string[];
    readonly field: (field: Field, save: (text: string) => void) => Row<unknown>;
    readonly fill: (part: Readonly<Record<string, string>>) => void;
  },
): Row<unknown>[] => fields.map((asked) => {
  const { key, label, isSecret = false } = asked;
  return field(
    { id: key, label, value: typed[key] ?? '', help: keyFieldHelp(asked, inEnvironment), whenEmpty: 'not changed', isSecret },
    (text) => fill({ [key]: isSecret ? typedSecret(text) : text }),
  );
});

/** The row that is selected when the page of an issue opens: the one after its status, which opens the browser. */
export const AFTER_STATUS = 1;

/** The page of one issue of a service that keeps them. */
export function issuePage(
  tui: TuiSessionState,
  { key, title, state, url }: { readonly key: string; readonly title: string; readonly state: string; readonly url?: string | undefined },
  say: (notice: string) => void,
  changeStatus: () => void,
): View<unknown> {
  return {
    title: key,
    lines: [title, url ?? ''].filter(Boolean).map((text) => ({ text })),
    rows: [
      { id: 'status', label: 'Status', detail: state, run: changeStatus },
      ...(url ? [
        { id: 'browse', label: 'Open it in the browser', run: () => openInBrowser(tui, url, say) },
        { id: 'copy', label: 'Copy its address', run: () => copyText(tui, url, 'the address', say) },
      ] : [{ id: 'copy', label: 'Copy its key', run: () => copyText(tui, key, 'the key', say) }]),
    ],
  };
}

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
