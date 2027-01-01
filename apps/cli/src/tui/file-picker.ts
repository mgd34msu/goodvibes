/** Choosing files of this computer on a page of the terminal app: its rows are what is in the folder that the typed path leads into. */
import { join } from 'node:path';
import type { Pages, View } from './pages.ts';
import { collapseHome } from './splash.ts';
import { asTyped, droppedFiles, entriesLike, entriesOf, typedPlace, type FolderEntry } from './file-path-input.ts';

interface PickerPage {
  readonly screen: Pick<Pages<unknown, unknown>, 'search' | 'selectedIndex'>;
  /** The folder that is shown as long as no path is typed. */
  readonly from: () => string;
  /** Draws the page, if it is still there. */
  readonly show: () => void;
  readonly take: (paths: readonly string[]) => void;
}

export class FilePicker {
  /** The entries of a folder come a moment later. */
  private listed: { readonly folder: string; readonly entries?: readonly FolderEntry[]; readonly problem?: string } | undefined;

  constructor(private readonly page: PickerPage) {}

  /** When the page is opened: what is in the folder may have changed since. */
  begin(): void {
    this.listed = undefined;
    this.look();
  }

  /** After what is typed may have changed. */
  look(): void {
    const { folder } = typedPlace(this.page.screen.search, this.page.from());
    if (folder === this.listed?.folder) return;
    const asked = { folder };
    this.listed = asked;
    const show = (found: { readonly entries: readonly FolderEntry[] } | { readonly problem: string }): void => {
      if (this.listed !== asked) return;
      this.listed = { ...asked, ...found };
      this.page.show();
    };
    void entriesOf(folder).then((entries) => show({ entries }), (err: unknown) => show({ problem: err instanceof Error ? err.message : String(err) }));
  }

  /** Files that were dropped on the terminal. Several of them are taken at once; `false` for anything that goes on with what is typed. */
  drop(text: string): boolean {
    const dropped = droppedFiles(text);
    // A whole path does not go on with the one that is typed already
    if (dropped.length === 1) this.page.screen.search = '';
    if (dropped.length <= 1) return false;
    this.page.take(dropped);
    return true;
  }

  private goInto(folder: string): void {
    this.page.screen.search = asTyped(folder);
    this.page.screen.selectedIndex = 0;
    this.page.show();
  }

  view(title: string, about?: string): View<unknown> {
    const { search } = this.page.screen;
    const { folder, start } = typedPlace(search, this.page.from());
    const { entries, problem } = this.listed ?? {};
    const found = entriesLike(entries ?? [], start);
    const shown = collapseHome(folder);
    return {
      title,
      lines: [
        ...(about ? [{ text: about }] : []),
        { text: `From ${shown}. Type the path of another file or folder, such as ${shown === '~/Downloads' ? '~/Documents/' : '~/Downloads/'}, or drop files here.` },
        ...(problem ? [{ text: problem, isWarning: true }] : []),
        ...(entries && found.length === 0 ? [{ text: start ? `Nothing there begins with "${start}".` : 'There is nothing in this folder.' }] : []),
      ],
      search,
      rows: found.map(({ name, isFolder }) => ({
        id: name,
        label: isFolder ? `${name}/` : name,
        run: () => (isFolder ? this.goInto(join(folder, name)) : this.page.take([join(folder, name)])),
      })),
    };
  }
}
