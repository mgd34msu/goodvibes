/**
 * A screen of the terminal app that is made of pages: each has a few sentences and rows to choose from,
 * a row may open another page or a line to type in, and Esc goes back the way that was taken.
 */
import type { ProgramRpcCall } from '@goodvibes/client-runtime';
import type { ModalKeyEvent, ModalNav } from './modal-keys/loaders.ts';
import { doneNotice, failure } from './modals/notice.ts';
import { longestPageScroll, type PageEditorView, type PageRow, type PageView } from './modals/pages.ts';
import type { TuiSessionState } from './tui-state.ts';
import { deleteLastCodePoint } from './width.ts';

export interface PageEditor<Visit> {
  readonly label: string;
  readonly help?: string | undefined;
  readonly isHidden?: boolean | undefined;
  /** What Enter does with it, when that is not to save it. */
  readonly enter?: string | undefined;
  /** What it held when it was opened. */
  readonly before: string;
  text: string;
  /** Esc was pressed once with something typed. */
  isLeaving?: boolean | undefined;
  readonly problemOf?: ((text: string) => string | undefined) | undefined;
  readonly save: (visit: Visit, text: string) => void;
}

export interface Pages<Page, Visit> {
  /** The pages gone through to the one shown, each with the row that was selected on it. */
  readonly path: Array<{ readonly page: Page; selectedIndex: number }>;
  selectedIndex: number;
  /** The rows of a longer text that were scrolled past. */
  scroll?: number | undefined;
  search: string;
  editor?: PageEditor<Visit> | undefined;
  statusNotice?: string | undefined;
}

export type Row<Visit> = PageRow & { readonly run?: ((visit: Visit) => void) | undefined };
export interface View<Visit> extends Omit<PageView, 'rows'> {
  readonly rows: ReadonlyArray<Row<Visit>>;
}

export interface PagesOnScreen {
  readonly view: PageView;
  readonly selectedIndex: number;
  readonly scroll?: number | undefined;
  readonly editor: PageEditorView | undefined;
  readonly notice: string | undefined;
}

/** What is drawn; everything that can change on the screen is in it. */
export function pagesOnScreen<Page, Visit>({ selectedIndex, scroll, editor, statusNotice }: Pages<Page, Visit>, view: View<Visit>): PagesOnScreen {
  return {
    view,
    selectedIndex,
    scroll,
    editor: editor && {
      label: editor.label,
      help: editor.help,
      isHidden: editor.isHidden === true,
      enter: editor.enter,
      text: editor.text,
      problem: editor.problemOf?.(editor.text),
    },
    notice: statusNotice,
  };
}

/** One visit to such a screen; it has ended when another screen or another host is shown. */
export abstract class PagesVisit<Page, Visit, Screen extends Pages<Page, Visit>> {
  protected readonly client: TuiSessionState['client'];
  protected readonly hostGen: number;

  constructor(
    readonly tui: TuiSessionState,
    protected readonly renderNow: () => void,
    readonly screen: Screen,
  ) {
    this.client = tui.client;
    this.hostGen = tui.hostGen;
  }

  /** Where the first page leads back to. */
  protected abstract leave(): void;

  readonly call: ProgramRpcCall = (method, params, options) => this.client.call(method, params, options);

  readonly isOver = (): boolean => {
    const shown: unknown = this.tui.activeWorkspaceModal;
    return this.tui.closed || this.tui.hostGen !== this.hostGen || shown !== this.screen;
  };

  say(text: string | undefined): void {
    if (this.isOver()) return;
    this.screen.statusNotice = text;
    this.renderNow();
  }

  /** Does something the service may refuse, and says so then. */
  attempt(work: () => Promise<unknown>, said?: string): void {
    void work().then(
      () => { if (said) this.say(doneNotice(said)); },
      (err: unknown) => this.say(failure(err)),
    );
  }

  open(page: Page, selectedIndex = 0): void {
    const { screen } = this;
    const shown = screen.path.at(-1);
    if (shown) shown.selectedIndex = screen.selectedIndex;
    screen.path.push({ page, selectedIndex });
    screen.selectedIndex = selectedIndex;
    this.clear();
    this.renderNow();
  }

  /** Goes back `pages` pages; from the first one the screen is left. */
  back(pages = 1): void {
    const { path } = this.screen;
    if (path.length <= pages) {
      this.leave();
      return;
    }
    path.splice(-pages);
    this.screen.selectedIndex = path.at(-1)?.selectedIndex ?? 0;
    this.clear();
    this.renderNow();
  }

  private clear(): void {
    this.screen.editor = undefined;
    this.screen.search = '';
    this.screen.scroll = 0;
    this.screen.statusNotice = undefined;
  }

  edit(editor: Omit<PageEditor<Visit>, 'text'>, text = editor.before): void {
    this.screen.statusNotice = undefined;
    this.screen.editor = { ...editor, text };
    this.renderNow();
  }
}

/** Esc: out of the line that is typed in, then out of the search; `false` when the page itself is left. */
export function escapeOnPage<Page, Visit>(screen: Pages<Page, Visit>): boolean {
  const { editor } = screen;
  if (editor && editor.text !== editor.before && !editor.isLeaving) {
    editor.isLeaving = true;
    screen.statusNotice = 'Esc again drops what you typed. Enter keeps it.';
  } else if (editor) {
    screen.editor = undefined;
    screen.statusNotice = undefined;
  } else if (screen.search) {
    screen.search = '';
    screen.selectedIndex = 0;
  } else {
    return false;
  }
  return true;
}

/** Typed or pasted text; `false` when nothing takes it. */
export function typeOnPage<Page, Visit>(screen: Pages<Page, Visit>, text: string, isSearchable: boolean): boolean {
  if (screen.editor) {
    screen.editor.text += text;
    screen.editor.isLeaving = false;
  } else if (isSearchable) {
    screen.search += text;
    screen.selectedIndex = 0;
  } else {
    return false;
  }
  screen.statusNotice = undefined;
  return true;
}

const SCROLL_PAGE = 10;

/** Up and down go through the rows first and then through the longer text. `false` when that is not where the key leads. */
function scrollOnPage<Page, Visit>(screen: Pages<Page, Visit>, view: View<Visit>, tui: TuiSessionState, { name }: ModalKeyEvent, nav: ModalNav): boolean {
  const longest = longestPageScroll({ ...pagesOnScreen(screen, view), ...tui.getSize() });
  const from = Math.min(screen.scroll ?? 0, longest);
  const isUp = nav === 'move-up' || name === 'up';
  const isDown = nav === 'move-down' || name === 'down';
  const step = name === 'home' || name === 'end'
    ? (name === 'end' ? longest : -longest)
    : name === 'pageup' || name === 'pagedown'
      ? (name === 'pagedown' ? SCROLL_PAGE : -SCROLL_PAGE)
      : isUp && from > 0 ? -1 : isDown && screen.selectedIndex >= view.rows.length - 1 ? 1 : 0;
  if (step === 0) return false;
  screen.scroll = Math.max(0, Math.min(longest, from + step));
  return true;
}

/** `false` when nothing changes on the screen. */
export function pressOnPage<Page, Visit extends { readonly tui: TuiSessionState }>(
  screen: Pages<Page, Visit>, view: View<Visit>, visit: Visit, ev: ModalKeyEvent, nav: ModalNav,
): boolean {
  const { rows, search } = view;
  const { editor } = screen;
  if (editor) {
    if (ev.name === 'return') {
      if (editor.problemOf?.(editor.text)) return false;
      if (editor.text === editor.before && editor.before) screen.editor = undefined;
      else editor.save(visit, editor.text);
    } else if (ev.name === 'backspace') {
      editor.text = deleteLastCodePoint(editor.text);
    } else if (ev.ctrl && ev.name === 'u') {
      editor.text = '';
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      return typeOnPage(screen, ev.char, false);
    }
    return true;
  }

  if (view.written && scrollOnPage(screen, view, visit.tui, ev, nav)) return true;
  const last = Math.max(0, rows.length - 1);
  const selected = Math.min(last, screen.selectedIndex);
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    screen.selectedIndex = Math.max(0, selected - (ev.name === 'home' ? last : ev.name === 'pageup' ? 5 : 1));
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    screen.selectedIndex = Math.min(last, selected + (ev.name === 'end' ? last : ev.name === 'pagedown' ? 5 : 1));
  } else if (nav === 'choose' || ev.name === 'return') {
    screen.selectedIndex = selected;
    screen.statusNotice = undefined;
    rows[selected]?.run?.(visit);
  } else if (ev.name === 'backspace' && screen.search) {
    screen.search = deleteLastCodePoint(screen.search);
    screen.selectedIndex = 0;
  } else if (ev.char && !ev.ctrl && !ev.alt) {
    return typeOnPage(screen, ev.char, search !== undefined);
  } else {
    return false;
  }
  return true;
}

/** The row a click is on. */
export function rowOfHit(hitId: string): number | undefined {
  const at = hitId.startsWith('page:') ? Number.parseInt(hitId.slice('page:'.length), 10) : Number.NaN;
  return Number.isInteger(at) ? at : undefined;
}
