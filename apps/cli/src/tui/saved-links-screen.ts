/** The web pages that were saved, which are the bookmarks of the Library in the web app, as pages of the terminal app: look through them, open, add, change and delete one. */
import {
  bookmarkChanges,
  BOOKMARKS_MODULE,
  changeBookmark,
  deleteBookmark,
  loadBookmarks,
  NEW_BOOKMARK,
  saveBookmark,
  typedBookmark,
  whyNotDone,
  type BookmarkItem,
  type ProgramRpcCall,
  type TypedBookmark,
} from '@goodvibes/client-runtime';
import { firstChars, shortTitle } from '@goodvibes/contracts';
import { withModule } from './modal-keys/loaders.ts';
import { oneLine } from './modals/mail.ts';
import { askFirst, copyText, headed, KeptRows, openInBrowser, ROW_CHARS } from './page-components.ts';
import { PagedRows } from './paged-list.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'list' | 'new' }
  | { readonly at: 'link' | 'change' | 'delete'; readonly link: BookmarkItem };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

/** In a smaller window a row has room for the title only. */
const COLUMNS_FOR_SITE = 60;
/** A longer title or address is cut above the rows and stands whole below them, where it scrolls. */
const LINE_CHARS = 200;

const inRow = (text: string): string => oneLine(firstChars(text, ROW_CHARS));
const siteOf = (url: string): string => (URL.canParse(url) ? new URL(url).host.replace(/^www\./, '') : '');

class SavedLinksScreen extends PagesScreen<Page> {
  readonly name = 'Saved Links';
  private readonly list: PagedRows<BookmarkItem>;
  /** What stands in the fields of a new link or of one that is changed. */
  private typed = NEW_BOOKMARK;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'list' });
    this.list = new PagedRows((page) => loadBookmarks(this.ask, page), () => this.showList());
  }

  begin(): void {
    this.show();
    void this.list.reload();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'bookmarks') void this.list.reload();
  }

  private readonly ask: ProgramRpcCall = (method, params, options) => withModule(this.tui, BOOKMARKS_MODULE, () => this.call(method, params, options));

  /** What is searched for on the first page, also while another one is open. */
  private get query(): string {
    const { path, search } = this.screen;
    return (path.length === 1 ? search : path[0]!.search ?? '').trim();
  }

  /** Rows of the first page above the links. */
  private get above(): number {
    return this.query ? 0 : 1;
  }

  /** The list was read again: the link that is selected stays selected. */
  private showList(): boolean {
    const { path, selectedIndex } = this.screen;
    const at = path.length === 1 ? selectedIndex : path[0]!.selectedIndex;
    return this.follow((page) => page.at === 'list', at < this.above ? at : this.above + this.list.selectedIndex);
  }

  protected override selected(page: Page, index: number): void {
    if (page.at === 'list') this.list.select(index - this.above);
  }

  protected override searched(page: Page, query: string): void {
    if (page.at === 'list') this.list.search(query);
  }

  private changesOf(link: BookmarkItem): readonly string[] {
    return Object.keys(bookmarkChanges(link, this.typed));
  }

  protected override isFilledIn(page: Page): boolean {
    if (page.at === 'new') return Object.values(this.typed).some((text) => text.trim() !== '');
    return page.at === 'change' && this.changesOf(page.link).length > 0;
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'list': return this.listView();
      case 'new': return this.formView('New link', NEW_BOOKMARK, () => this.add());
      case 'link': return this.linkView(this.asNow(page.link));
      case 'change': return this.formView('Change this link', typedBookmark(page.link), () => this.change(page.link));
      case 'delete': return askFirst({
        title: 'Delete this link?',
        about: `"${shortTitle(oneLine(page.link.title), ROW_CHARS)}" is deleted for good.`,
        label: 'Delete it',
        back: () => this.back(),
        act: () => this.delete(page.link),
      });
    }
  }

  /** The agent or the web app can have changed it since it was opened. */
  private asNow(link: BookmarkItem): BookmarkItem {
    return this.list.rows?.find(({ id }) => id === link.id) ?? link;
  }

  private readonly kept = new KeptRows<BookmarkItem>();

  private rowsOf(links: readonly BookmarkItem[]): readonly Row[] {
    const hasSites = this.tui.getSize().cols >= COLUMNS_FOR_SITE;
    return this.kept.of(links, String(hasSites), (link) => ({
      id: link.id,
      label: inRow(link.title),
      right: hasSites ? inRow(siteOf(link.url)) : undefined,
      run: () => this.openLink(link),
    }));
  }

  /** What was typed just now may not be answered yet: then the first link that is found opens. */
  private openLink(link: BookmarkItem): void {
    const { query } = this;
    if (query === this.list.shownQuery) {
      this.open({ at: 'link', link });
      return;
    }
    void this.list.reload().then(() => {
      const [found] = this.list.rows ?? [];
      if (found && !this.isOver() && this.page.at === 'list' && this.query === query && this.list.shownQuery === query) this.open({ at: 'link', link: found });
    });
  }

  private listView(): View {
    const { query, list: { rows, total, problem, shownQuery } } = this;
    const count = total.toLocaleString();
    return {
      title: '',
      lines: [
        ...(problem === undefined ? [] : [{ text: whyNotDone('The links could not be loaded', problem), isWarning: true }]),
        ...(rows
          ? (total > 0 ? [] : [{ text: shownQuery ? 'No link has these words.' : 'Web pages you want to find again stand here. The agent can save one too.' }])
          : problem === undefined ? [{ text: 'Loading…' }] : []),
      ],
      search: rows && (total > 0 || query || shownQuery) ? this.screen.search : undefined,
      rowsToCome: total - (rows?.length ?? 0),
      rows: [
        ...(query ? [] : [{
          id: 'new',
          label: 'New link',
          run: () => {
            this.typed = NEW_BOOKMARK;
            this.open({ at: 'new' });
          },
        }]),
        ...headed(shownQuery ? `${count} found` : total === 1 ? '1 link' : `${count} links`, this.rowsOf(rows ?? [])),
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.list.reload() }]),
      ],
    };
  }

  private readonly written = new WeakMap<BookmarkItem, { readonly text: string }>();

  /** The note, below what is too long to stand above the rows. The same object as long as it is the same link: its lines are kept for it. */
  private writtenOf(link: BookmarkItem): { readonly text: string } | undefined {
    const text = [...[link.title, link.url].filter((one) => one.length > LINE_CHARS), link.notes].filter(Boolean).join('\n\n');
    if (!text) return undefined;
    const written = this.written.get(link) ?? { text };
    this.written.set(link, written);
    return written;
  }

  private linkView(link: BookmarkItem): View {
    const { title, url, tags } = link;
    const say = (notice: string): void => this.say(notice);
    return {
      title: siteOf(url),
      lines: [
        { text: shortTitle(title, LINE_CHARS) },
        { text: shortTitle(url, LINE_CHARS) },
        ...(tags.length > 0 ? [{ text: `Tags: ${tags.join(', ')}` }] : []),
      ],
      rows: [
        { id: 'browse', label: 'Open it in the browser', run: () => openInBrowser(this.tui, url, say) },
        { id: 'copy', label: 'Copy its address', run: () => copyText(this.tui, url, 'the address', say) },
        {
          id: 'change',
          label: 'Change it',
          run: () => {
            this.typed = typedBookmark(link);
            this.open({ at: 'change', link });
          },
        },
        { id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete', link }) },
      ],
      written: this.writtenOf(link),
    };
  }

  private formView(title: string, before: TypedBookmark, save: () => void): View {
    const { typed } = this;
    const put = (part: Partial<TypedBookmark>): void => { this.typed = { ...this.typed, ...part }; };
    const isTouched = (Object.keys(before) as Array<keyof TypedBookmark>).some((key) => typed[key] !== before[key]);
    return {
      title,
      lines: [],
      rows: [
        this.field({ id: 'title', label: 'Title', value: typed.title }, (text) => put({ title: text })),
        this.field({ id: 'url', label: 'Address', value: typed.url, help: 'The whole address, such as https://example.com/page.' }, (text) => put({ url: text })),
        this.field({ id: 'notes', label: 'Note', value: typed.notes, help: 'If you like.', whenEmpty: '', isLong: true }, (text) => put({ notes: text })),
        this.field({ id: 'tags', label: 'Tags', value: typed.tags, help: 'With commas between them, if you like.', whenEmpty: '' }, (text) => put({ tags: text })),
        ...(isTouched && typed.title.trim() && typed.url.trim() ? [{ id: 'save', label: 'Save it', decides: true, run: save }] : []),
      ],
    };
  }

  private add(): void {
    const { typed } = this;
    this.work('Saving', async () => {
      await saveBookmark(this.ask, typed);
      this.isSaved(typed, 'new', () => this.back());
      return 'Saved the link';
    });
  }

  private change(link: BookmarkItem): void {
    const { typed } = this;
    this.work('Saving', async () => {
      const saved = await changeBookmark(this.ask, link, typed);
      this.isSaved(typed, 'change', () => {
        this.back(2);
        this.open({ at: 'link', link: saved });
      });
      return 'Saved the link';
    });
  }

  /** Leaves the fields, unless more was typed meanwhile. */
  private isSaved(typed: TypedBookmark, at: Page['at'], leave: () => void): void {
    if (this.typed === typed) {
      this.typed = NEW_BOOKMARK;
      if (!this.isOver() && this.page.at === at) leave();
    }
    void this.list.reload();
  }

  private delete(link: BookmarkItem): void {
    this.work('Deleting', async () => {
      await deleteBookmark(this.ask, link);
      const { page } = this;
      if (!this.isOver() && page.at === 'delete' && page.link.id === link.id) this.back(2);
      void this.list.reload();
      return 'Deleted the link';
    });
  }
}

export function openSavedLinksScreen(tui: TuiSessionState, actions: Actions): void {
  new SavedLinksScreen(tui, actions).begin();
}
