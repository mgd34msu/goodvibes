/**
 * A screen of the terminal app that is made of pages: each has a few sentences and rows to choose from,
 * a row may open another page or a line to type in, and Esc goes back the way that was taken.
 */
import { loadsByItself, type ClientRuntimeState, type ProgramRpcCall } from '@goodvibes/client-runtime';
import { firstChars } from '@goodvibes/contracts';
import { isSwitchedOn, switchedOffText } from '@goodvibes/contracts/module-start-failures';
import { SAID_ELSEWHERE_MS, sayBelowChat } from './status-notice.ts';
import { ComposerBuffer } from './composer.ts';
import type { ModalKeyEvent, ModalNav } from './modal-keys/loaders.ts';
import { doneNotice, failedNotice, failure, saysAway } from './modals/notice.ts';
import { pageScroll, type PageEditorView, type PageRow, type PageView } from './modals/pages.ts';
import { JUST_SHOWN_MS } from './keypress-guard.ts';
import { switchedOff } from './page-components.ts';
import type { TuiSessionState } from './tui-state.ts';
import { cursorIn, keyInText, onOneLine, pressedInLine, typedInLine } from './text-input-line.ts';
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
  /** What a text of several lines is written in; `text` is the same. Shift+Enter starts a new line in it. */
  buffer?: ComposerBuffer | undefined;
  /** Esc was pressed once with something typed. */
  isLeaving?: boolean | undefined;
  readonly problemOf?: ((text: string) => string | undefined) | undefined;
  readonly save: (visit: Visit, text: string) => void;
}

export interface Pages<Page, Visit> {
  /** The pages gone through to the one shown, each with the row that was selected on it and what was searched for there. */
  readonly path: Array<{ readonly page: Page; selectedIndex: number; search?: string }>;
  selectedIndex: number;
  /** The rows of a longer text that were scrolled past. */
  scroll?: number | undefined;
  /** The notice that stood there when it was scrolled. */
  scrolledUnder?: string | undefined;
  search: string;
  editor?: PageEditor<Visit> | undefined;
  statusNotice?: string | undefined;
  /** The row the selection stands on, and since when. With `isMoved` the person has just chosen another one, which isn't known yet. */
  underSelection?: { readonly id: string | undefined; readonly since: number; readonly isMoved?: boolean | undefined } | undefined;
  /** When the page put the selection on the first entry of what came late. */
  begunAt?: number | undefined;
}

export type Row<Visit> = PageRow & {
  readonly run?: ((visit: Visit) => void) | undefined;
  /** It allows, buys, sends, deletes, starts or stops something: the key press that brought it up doesn't count for it. */
  readonly decides?: boolean | undefined;
};
export interface View<Visit> extends Omit<PageView, 'rows'> {
  readonly rows: ReadonlyArray<Row<Visit>>;
}

export interface PagesOnScreen {
  readonly view: PageView;
  readonly isToRead?: boolean | undefined;
  readonly selectedIndex: number;
  readonly scroll?: number | undefined;
  readonly isNoticeNew: boolean;
  readonly editor: PageEditorView | undefined;
  readonly notice: string | undefined;
}

/** The person went on to another row, or typed what brought another one up. */
const MOVED = { id: undefined, since: 0, isMoved: true } as const;

/** The selection stays where it is when the rows of a page change by themselves: another one can come to stand under it. */
function noteUnderSelection<Page, Visit>(screen: Pages<Page, Visit>, { rows }: View<Visit>): void {
  const id = rows[Math.min(rows.length - 1, screen.selectedIndex)]?.id;
  const { underSelection } = screen;
  if (underSelection?.isMoved) screen.underSelection = { id, since: underSelection.since };
  else if (id !== underSelection?.id) screen.underSelection = { id, since: Date.now() };
}

/** What is drawn; everything that can change on the screen is in it. */
export function pagesOnScreen<Page, Visit>(screen: Pages<Page, Visit>, view: View<Visit>): PagesOnScreen {
  noteUnderSelection(screen, view);
  const { selectedIndex, scroll, editor, statusNotice } = screen;
  return {
    view,
    isToRead: view.rows.every(({ run }) => run === undefined),
    selectedIndex,
    scroll,
    isNoticeNew: isNoticeNew(screen),
    editor: editor && {
      label: editor.label,
      help: editor.help,
      isHidden: editor.isHidden === true,
      enter: editor.enter,
      text: editor.text,
      cursor: editor.buffer?.getCursor(),
      cursorInLine: cursorIn(editor, editor.text),
      problem: editor.problemOf?.(editor.text),
    },
    notice: statusNotice,
  };
}

/** What was done, and with `isPartly` also what was not. */
export interface PartlyDone {
  readonly said: string;
  readonly isPartly: boolean;
}

/** Said when something else is chosen while a screen does one thing after the other. */
export const stillDoing = (doing = 'Saving'): string => `${doing} still goes on. Choose this again after it.`;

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

  /** The title of the whole screen. */
  abstract readonly name: string;

  /** Where the first page leads back to. */
  protected abstract leave(): void;

  readonly call: ProgramRpcCall = (method, params, options) => this.client.call(method, params, options);

  /** On a connection that may not do everything, a page leaves out the rows GoodVibes would refuse there. */
  protected get mayDoEverything(): boolean {
    return this.client.getState().rights === undefined;
  }

  readonly isOver = (): boolean => {
    const shown: unknown = this.tui.activeWorkspaceModal;
    return this.tui.closed || this.tui.hostGen !== this.hostGen || shown !== this.screen;
  };

  say(text: string | undefined): void {
    if (this.isOver()) return;
    this.screen.statusNotice = text;
    this.renderNow();
  }

  /** Does something that is done once for a key press: neither again nor for what stands there afterwards. */
  doOnce(run: () => void): void {
    this.spendAgain = this.tui.onePress.spend();
    run();
    this.spendAgain = undefined;
  }

  private spendAgain: (() => void) | undefined;

  /** Says how something ended, or `elsewhere` below the chat when the screen was closed meanwhile. */
  protected sayEnd(notice: string, elsewhere: string): void {
    if (!this.isOver()) this.say(notice);
    else if (this.tui.hostGen === this.hostGen) sayBelowChat(this.tui, this.renderNow, elsewhere, SAID_ELSEWHERE_MS);
  }

  /** Does something the service may refuse, and says so then, also when the screen was closed meanwhile. */
  attempt(work: () => Promise<unknown>, said?: string | (() => string)): void {
    const { spendAgain } = this;
    void work().finally(() => spendAgain?.()).then(
      () => { if (said) this.say(doneNotice(typeof said === 'string' ? said : said())); },
      (err: unknown) => this.sayFailure(err),
    );
  }

  protected sayFailure(err: unknown, doing?: string): void {
    const what = doing === undefined ? this.name : `${this.name}, ${doing.charAt(0).toLowerCase()}${doing.slice(1)}`;
    this.sayEnd(failure(err), `${what}: ${err instanceof Error ? err.message : String(err)}`);
  }

  /** The same for what only this screen shows: nobody asks how it ended once it is closed. */
  attemptHere(work: () => Promise<unknown>): void {
    this.attempt(() => work().catch((err: unknown) => { if (!this.isOver()) throw err; }));
  }

  open(page: Page, selectedIndex = 0): void {
    const { screen } = this;
    const shown = screen.path.at(-1);
    if (shown) {
      shown.selectedIndex = screen.selectedIndex;
      shown.search = screen.search;
    }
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
    const { selectedIndex = 0, search = '' } = path.at(-1) ?? {};
    this.screen.selectedIndex = selectedIndex;
    this.clear();
    // The row that was selected is one of those that were found.
    this.screen.search = search;
    this.renderNow();
  }

  /**
   * For something that is begun on the page shown now and takes a while. What this returns goes back from the last `pages` pages, also
   * when the person is on the first of them again by then, but not from any other: the same page opened again is another one.
   */
  backFromHere(pages = 1): () => void {
    const { path } = this.screen;
    const over = pages > 0 ? path.slice(-pages) : [];
    return () => {
      const shown = path.at(-1);
      if (!this.isOver() && shown && over.includes(shown)) this.back(1 + over.indexOf(shown));
    };
  }

  /** The same for what is typed: closes it once it was taken, unless something else is typed by then. */
  protected closeOnceTaken(): () => void {
    const { screen } = this;
    const { editor } = screen;
    const text = editor?.text;
    return () => { if (screen.editor === editor && editor?.text === text) screen.editor = undefined; };
  }

  /** A list that is read page by page has changed: the page that shows it goes to the row selected there. False when nobody looks at it any more. */
  follow(isPageOfIt: (page: Page) => boolean, selectedIndex: number): boolean {
    if (this.isOver()) return false;
    const { screen } = this;
    for (const shown of screen.path) if (isPageOfIt(shown.page)) shown.selectedIndex = selectedIndex;
    if (screen.path.slice(-1).some(({ page }) => isPageOfIt(page))) screen.selectedIndex = selectedIndex;
    this.renderNow();
    return true;
  }

  private clear(): void {
    this.screen.editor = undefined;
    this.screen.search = '';
    this.screen.scroll = undefined;
    this.screen.statusNotice = undefined;
    this.screen.underSelection = undefined;
  }

  edit(editor: Omit<PageEditor<Visit>, 'text' | 'buffer'>, text = editor.before): void {
    this.screen.statusNotice = undefined;
    this.screen.editor = { ...editor, text };
    this.renderNow();
  }

  /** The same for a text of several lines. */
  write(editor: Omit<PageEditor<Visit>, 'text' | 'buffer'>, text = editor.before): void {
    this.edit(editor, text);
    const buffer = new ComposerBuffer();
    buffer.setValue(text);
    if (this.screen.editor) this.screen.editor.buffer = buffer;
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
    screen.underSelection = MOVED;
  } else {
    return false;
  }
  return true;
}

/** Typed or pasted text; `false` when nothing takes it. */
export function typeOnPage<Page, Visit>(screen: Pages<Page, Visit>, text: string, isSearchable: boolean): boolean {
  const { editor } = screen;
  if (editor?.buffer) {
    editor.buffer.insert(text);
    wrote(editor, editor.buffer);
  } else if (editor) {
    editor.text = typedInLine(editor, onOneLine(text))(editor.text);
    editor.isLeaving = false;
  } else if (isSearchable) {
    screen.search += onOneLine(text);
    screen.selectedIndex = 0;
    screen.underSelection = MOVED;
  } else {
    return false;
  }
  screen.statusNotice = undefined;
  return true;
}

const SCROLL_PAGE = 10;

/** What is known of how the longer text of a page is scrolled. */
export type Scrolled = Pick<Pages<unknown, unknown>, 'selectedIndex' | 'scroll' | 'scrolledUnder' | 'statusNotice'>;

export function isNoticeNew(screen: Scrolled): boolean {
  if (screen.statusNotice === undefined) screen.scrolledUnder = undefined;
  return screen.statusNotice !== screen.scrolledUnder;
}

/** Up and down go through the rows first and then through the longer text. `false` when that is not where the key leads. */
export function scrollOnPage(screen: Scrolled, page: PagesOnScreen, tui: TuiSessionState, { name }: ModalKeyEvent, nav: ModalNav): boolean {
  const scrolled = pageScroll({ ...page, ...tui.getSize() });
  if (!scrolled || scrolled.longest === 0) return false;
  const { from, longest, room } = scrolled;
  // One line stays in sight, so that it is seen where it goes on
  const pageRows = Math.min(SCROLL_PAGE, Math.max(1, room - 1));
  const isUp = nav === 'move-up' || name === 'up';
  const isDown = nav === 'move-down' || name === 'down';
  const step = name === 'home' || name === 'end'
    ? (name === 'end' ? longest : -longest)
    : name === 'pageup' || name === 'pagedown'
      ? (name === 'pagedown' ? pageRows : -pageRows)
      : isUp && from > 0 ? -1 : isDown && screen.selectedIndex >= page.view.rows.length - 1 ? 1 : 0;
  if (step === 0) return false;
  screen.scroll = Math.max(0, Math.min(longest, from + step));
  screen.scrolledUnder = screen.statusNotice;
  return true;
}

function wrote<Visit>(editor: PageEditor<Visit>, buffer: ComposerBuffer): void {
  editor.text = buffer.getDisplayText();
  editor.isLeaving = false;
}

/** The keys that go through a text of several lines or change it, the same as in the message box; `false` for the others. */
function pressInText(buffer: ComposerBuffer, ev: ModalKeyEvent): boolean {
  const { name, ctrl, alt, shift } = ev;
  if ((name === 'return' && (shift || alt)) || (name === 'j' && ctrl)) buffer.insertNewline();
  else if (name === 'up') buffer.moveUpOrHistory();
  else if (name === 'down') buffer.moveDownOrHistory();
  else {
    const press = keyInText(ev);
    press?.(buffer);
    return press !== undefined;
  }
  return true;
}

/** `false` when nothing changes on the screen. */
export function pressOnPage<Page, Visit>(
  screen: Pages<Page, Visit>,
  viewNow: () => View<Visit>,
  visit: Visit & { readonly tui: TuiSessionState; doOnce(run: () => void): void },
  ev: ModalKeyEvent,
  nav: ModalNav,
): boolean {
  const view = viewNow();
  const { rows, search } = view;
  const { editor } = screen;
  if (editor) {
    if (editor.buffer && pressInText(editor.buffer, ev)) {
      wrote(editor, editor.buffer);
    } else if (ev.name === 'return') {
      if (editor.problemOf?.(editor.text)) return false;
      if (editor.text === editor.before && editor.before) screen.editor = undefined;
      else visit.doOnce(() => editor.save(visit, editor.text));
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      return typeOnPage(screen, ev.char, false);
    } else {
      editor.text = pressedInLine(editor, ev)?.(editor.text) ?? editor.text;
    }
    return true;
  }

  if (scrollOnPage(screen, pagesOnScreen(screen, view), visit.tui, ev, nav)) return true;
  const last = Math.max(0, rows.length - 1);
  const selected = Math.min(last, screen.selectedIndex);
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    screen.selectedIndex = Math.max(0, selected - (ev.name === 'home' ? last : ev.name === 'pageup' ? 5 : 1));
    screen.underSelection = MOVED;
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    screen.selectedIndex = Math.min(last, selected + (ev.name === 'end' ? last : ev.name === 'pagedown' ? 5 : 1));
    screen.underSelection = MOVED;
  } else if (nav === 'choose' || ev.name === 'return') {
    screen.selectedIndex = selected;
    screen.statusNotice = undefined;
    const row = rows[selected];
    const { id, since = 0 } = screen.underSelection ?? {};
    const { begunAt = 0 } = screen;
    screen.begunAt = undefined;
    if (row && Date.now() - (row.decides && row.id === id ? since : begunAt) < JUST_SHOWN_MS) {
      screen.statusNotice = 'This has only just come up. Choose it again.';
      screen.underSelection = { id, since: 0 };
    } else if (row?.decides) visit.doOnce(() => row.run?.(visit));
    else row?.run?.(visit);
    if (!screen.editor && viewNow().rows[screen.selectedIndex]?.decides) visit.tui.onePress.spend();
  } else if ((ev.name === 'backspace' || (ev.ctrl && ev.name === 'u')) && screen.search) {
    screen.search = ev.ctrl && ev.name === 'u' ? '' : deleteLastCodePoint(screen.search);
    screen.selectedIndex = 0;
    screen.underSelection = MOVED;
  } else if (ev.char && !ev.ctrl && !ev.alt) {
    return typeOnPage(screen, ev.char, search !== undefined);
  } else {
    return false;
  }
  return true;
}

/** What a screen of pages can show that changes in the service, each with the count the client keeps of its changes. */
const CHANGES = {
  mail: ({ mailChanges }: ClientRuntimeState) => mailChanges,
  calendar: ({ calendarChanges }: ClientRuntimeState) => calendarChanges,
  dates: ({ occasionChanges }: ClientRuntimeState) => occasionChanges,
  machines: ({ listChanges }: ClientRuntimeState) => listChanges?.['machines'],
  agentModels: ({ listChanges }: ClientRuntimeState) => listChanges?.['agentModels'],
  linkedComputers: ({ listChanges }: ClientRuntimeState) => listChanges?.['linkedComputers'],
  devices: ({ listChanges }: ClientRuntimeState) => listChanges?.['devices'],
  passkeys: ({ listChanges }: ClientRuntimeState) => listChanges?.['passkeys'],
  relay: ({ listChanges }: ClientRuntimeState) => listChanges?.['relay'],
  accessKeys: ({ listChanges }: ClientRuntimeState) => listChanges?.['accessKeys'],
  savedKeys: ({ listChanges }: ClientRuntimeState) => listChanges?.['savedKeys'],
  allowedOrigins: ({ listChanges }: ClientRuntimeState) => listChanges?.['allowedOrigins'],
  sshHosts: ({ listChanges }: ClientRuntimeState) => listChanges?.['sshHosts'],
  speech: ({ listChanges }: ClientRuntimeState) => listChanges?.['speech'],
  triggers: ({ listChanges }: ClientRuntimeState) => listChanges?.['triggers'],
  workflowRuns: ({ listChanges }: ClientRuntimeState) => listChanges?.['workflowRuns'],
  undelivered: ({ listChanges }: ClientRuntimeState) => listChanges?.['undelivered'],
  diagnostics: ({ listChanges }: ClientRuntimeState) => listChanges?.['diagnostics'],
  checkins: ({ listChanges }: ClientRuntimeState) => listChanges?.['checkins'],
  assistant: ({ listChanges }: ClientRuntimeState) => listChanges?.['assistant'],
  bookmarks: ({ listChanges }: ClientRuntimeState) => listChanges?.['bookmarks'],
  owner: ({ listChanges }: ClientRuntimeState) => listChanges?.['owner'],
  payments: ({ listChanges }: ClientRuntimeState) => listChanges?.['payments'],
  purchases: ({ purchaseChanges }: ClientRuntimeState) => purchaseChanges,
  board: ({ boardChanges }: ClientRuntimeState) => boardChanges,
  proposals: ({ skillProposalChanges }: ClientRuntimeState) => skillProposalChanges,
  rooms: ({ roomChanges }: ClientRuntimeState) => roomChanges,
};
export type ChangeKind = keyof typeof CHANGES;
const CHANGE_KINDS = Object.keys(CHANGES) as ChangeKind[];

/** A screen of pages as one object, which is all the terminal has to know of it. */
export interface PagesModal {
  readonly kind: 'pages';
  /** The title of the whole screen. */
  readonly name: string;
  onScreen(): PagesOnScreen;
  say(text: string | undefined): void;
  press(ev: ModalKeyEvent, nav: ModalNav): void;
  type(text: string): void;
  click(hitId: string): void;
  /** Esc: out of what is typed in, then a page back. */
  escape(): void;
  /**
   * Something of this kind has changed in the service. Without a kind it may be anything: the service was away, or a module
   * was switched on or off.
   */
  onChanges(kind?: ChangeKind): void;
  /** Notes that this screen asks something of a module. */
  asks(moduleId: string): void;
  /** Notes that the module has answered, so it is on. */
  answeredBy(moduleId: string): void;
  /** Looks which of the modules this screen has asked are switched off by now. */
  followModules(): Promise<void>;
  /** Takes back that the service can't be reached. */
  forgetAway(): void;
}

/** Tells the pages that are open what has changed in the service. After it was away that may be anything. */
export function tellPages(tui: TuiSessionState, wasAway: boolean, now: ClientRuntimeState, before: ClientRuntimeState): void {
  const open = tui.activeWorkspaceModal;
  if (open?.kind !== 'pages') return;
  if (wasAway || now.listChanges?.modules !== before.listChanges?.modules) {
    open.onChanges();
    // Without an answer the page says itself what it could not load.
    open.followModules().catch(() => {});
  } else for (const kind of CHANGE_KINDS) if (CHANGES[kind](now) !== CHANGES[kind](before)) open.onChanges(kind);
}

/** Whether nothing else takes the notice back once the connection is there again. What could not be loaded says so until it is. */
const isLeftOver = (notice: string | undefined): boolean => saysAway(notice) && !loadsByItself(notice ?? '');

/** The connection is back: no screen goes on saying that it isn't. */
export function forgetAway(open: TuiSessionState['activeWorkspaceModal']): void {
  if (open?.kind === 'pages') open.forgetAway();
  else if (open && 'statusNotice' in open && isLeftOver(open.statusNotice)) open.statusNotice = undefined;
}

/** More than fits into a row of the widest window. */
const ROW_CHARS = 200;

/** Something that is filled in on a page. */
export interface Field {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly help?: string | undefined;
  /** What stands there while it is empty. */
  readonly whenEmpty?: string | undefined;
  readonly isSecret?: boolean | undefined;
  /** It may have several lines. */
  readonly isLong?: boolean | undefined;
  /** What is wrong with a text, which is not taken then. */
  readonly problemOf?: ((text: string) => string | undefined) | undefined;
}

/** What such a screen has in common with the others: only its pages and where it leads back to are its own. */
export abstract class PagesScreen<Page> extends PagesVisit<Page, unknown, Pages<Page, unknown>> implements PagesModal {
  readonly kind = 'pages';
  private readonly openedAt = Date.now();

  constructor(tui: TuiSessionState, renderNow: () => void, first: Page) {
    super(tui, renderNow, { path: [{ page: first, selectedIndex: 0 }], selectedIndex: 0, search: '' });
  }

  protected abstract view(page: Page): View<unknown>;

  /** The modules this screen has asked something, each with its name when it was switched off since. */
  private readonly modules = new Map<string, string | undefined>();
  private lookedAtModules = 0;

  asks(moduleId: string): void {
    if (!this.modules.has(moduleId)) this.modules.set(moduleId, undefined);
  }

  answeredBy(moduleId: string): void {
    this.modules.set(moduleId, undefined);
  }

  async followModules(): Promise<void> {
    if (this.modules.size === 0) return;
    const turn = ++this.lookedAtModules;
    const { modules } = await this.call('modules.list', {}) as { readonly modules: ReadonlyArray<{ id: string; name: string; enabled: boolean; bootError?: string }> };
    if (turn !== this.lookedAtModules) return;
    for (const listed of modules) {
      if (this.modules.has(listed.id)) this.modules.set(listed.id, isSwitchedOn(listed) ? undefined : listed.name);
    }
    if (!this.isOver()) this.renderNow();
  }

  /** Whether a page shows something of a module. */
  protected isOf(_moduleId: string, _page: Page): boolean {
    return true;
  }

  /** What stands on a page now. When its module was switched off elsewhere, it is that; a line that is being typed in stays. */
  private viewNow(page: Page): View<unknown> {
    const off = this.screen.editor ? undefined : [...this.modules].find(([moduleId, name]) => name !== undefined && this.isOf(moduleId, page));
    if (!off) return this.view(page);
    const [moduleId, name = moduleId] = off;
    return switchedOff(switchedOffText({ name }), () => this.work('Switching it on', async () => {
      await this.call('modules.setEnabled', { moduleId, enabled: true });
      this.answeredBy(moduleId);
      this.onChanges();
      return `The module "${name}" is switched on`;
    }));
  }

  /** Runs after a key has selected another row, or would have gone further down if there were more. */
  protected selected(_page: Page, _index: number): void {}

  /** Runs after something else is searched for on a page. */
  protected searched(_page: Page, _query: string): void {}

  /** Whether something is filled in on a page that is lost when it is left. */
  protected isFilledIn(_page: Page): boolean {
    return false;
  }

  /** The person has said twice that this is to be dropped. For a page that can be opened again while its screen is there. */
  protected drop(_page: Page): void {}

  onChanges(_kind?: ChangeKind): void {}

  forgetAway(): void {
    if (isLeftOver(this.screen.statusNotice)) this.screen.statusNotice = undefined;
  }

  /** The row for something that is filled in. */
  field({ id, label, value, help, whenEmpty = 'missing', isSecret = false, isLong = false, problemOf }: Field, save: (text: string) => void): Row<unknown> {
    const editor = {
      label,
      help,
      problemOf,
      isHidden: isSecret,
      before: value,
      save: (_: unknown, text: string): void => {
        this.screen.editor = undefined;
        save(isLong ? text : text.trim());
        this.renderNow();
      },
    };
    return {
      id,
      label,
      detail: value.trim() === '' ? whenEmpty : isSecret ? 'filled in' : isLong ? firstChars(value.trim(), ROW_CHARS).replace(/\s+/g, ' ') : value,
      run: () => (isLong ? this.write(editor) : this.edit(editor)),
    };
  }

  /** Changes what the pages show; on each the same row stays selected. */
  protected keepingRows(change: () => void): void {
    const { screen } = this;
    const { path } = screen;
    let { search } = screen;
    const rowsOf = (shown: typeof path[number]): readonly Row<unknown>[] => {
      screen.search = shown === path.at(-1) ? search : shown.search ?? '';
      return this.view(shown.page).rows;
    };
    if (path.at(-1)) path.at(-1)!.selectedIndex = screen.selectedIndex;
    const selected = path.map((shown) => rowsOf(shown)[shown.selectedIndex]?.id);
    change();
    ({ search } = screen);
    path.forEach((shown, i) => {
      const at = rowsOf(shown).findIndex(({ id }) => id === selected[i]);
      if (at >= 0) shown.selectedIndex = at;
    });
    screen.search = search;
    screen.selectedIndex = path.at(-1)?.selectedIndex ?? 0;
    if (!this.isOver()) this.renderNow();
  }

  /** The person has moved the selection or typed in the search. */
  protected isTouched = false;

  /** Selects the first entry of what came late. */
  protected beginAt(index: number): void {
    const { screen } = this;
    if (this.isOver() || index < 0 || index === screen.selectedIndex) return;
    screen.selectedIndex = index;
    screen.begunAt = Date.now();
    this.renderNow();
  }

  /** What `work` is doing now. */
  private doing: string | undefined;

  /** The line that is typed in while a key is pressed, and where it stands. */
  private typedIn: { readonly editor: PageEditor<unknown>; readonly on: unknown; readonly search: string } | undefined;

  /** For what Enter takes from a line. What this returns opens the line again with its text when that could not be used, unless something else is shown or typed by then. */
  protected openAgain(): () => void {
    const { screen, typedIn } = this;
    return () => {
      if (typedIn && !this.isOver() && !screen.editor && screen.path.at(-1) === typedIn.on && screen.search === typedIn.search) screen.editor = typedIn.editor;
    };
  }

  /** Does something that takes a while, once at a time, and says what came of it, also when the screen was closed meanwhile. */
  protected work(doing: string, work: () => Promise<string | PartlyDone>): void {
    const openAgain = this.openAgain();
    if (this.doing !== undefined) {
      openAgain();
      this.say(this.doing === doing ? `${doing}…` : stillDoing(this.doing));
      return;
    }
    this.doing = doing;
    const spendAgain = this.tui.onePress.spend();
    this.say(`${doing}…`);
    void work().finally(() => {
      this.doing = undefined;
      spendAgain();
    }).then(
      (done) => {
        const { said, isPartly } = typeof done === 'string' ? { said: done, isPartly: false } : done;
        this.sayEnd((isPartly ? failedNotice : doneNotice)(said), said);
      },
      (err: unknown) => {
        openAgain();
        this.sayFailure(err, doing);
      },
    );
  }

  /** Esc was pressed once on a page with something filled in. */
  private isDropping = false;

  override readonly isOver = (): boolean => {
    const shown: unknown = this.tui.activeWorkspaceModal;
    return this.tui.closed || this.tui.hostGen !== this.hostGen || shown !== this;
  };

  protected get page(): Page {
    return this.screen.path.at(-1)!.page;
  }

  show(): void {
    this.tui.activeWorkspaceModal = this;
    this.renderNow();
  }

  onScreen(): PagesOnScreen {
    return pagesOnScreen(this.screen, this.sayingAwaited(this.viewNow(this.page)));
  }

  /** What has not come yet may wait for the person, such as for 1Password to be unlocked. That says more than that it is loading. */
  private sayingAwaited(view: View<unknown>): View<unknown> {
    const awaits = this.client.getState().waitingCalls?.find((call) => call.awaits !== undefined && call.since >= this.openedAt)?.awaits;
    return awaits === undefined ? view : { ...view, lines: view.lines.map((line) => (line.text === 'Loading…' ? { ...line, text: awaits } : line)) };
  }

  press(ev: ModalKeyEvent, nav: ModalNav): void {
    const { page } = this;
    this.isDropping = false;
    const { selectedIndex: before, search, editor, path } = this.screen;
    this.typedIn = editor && { editor, on: path.at(-1), search };
    const hasChanged = pressOnPage(this.screen, () => this.viewNow(this.page), this, ev, nav);
    this.typedIn = undefined;
    if (!hasChanged) return;
    const hasMoved = this.page === page && this.screen.selectedIndex !== before;
    if (hasMoved || this.screen.search !== search) this.isTouched = true;
    // At the end of what is loaded the selection stays where it is, and more is asked for.
    const wantsMore = ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end';
    if (hasMoved || (wantsMore && this.page === page && !this.screen.editor)) this.selected(page, this.screen.selectedIndex);
    if (this.page === page && this.screen.search !== search) this.searched(page, this.screen.search);
    this.renderNow();
  }

  type(text: string): void {
    const { search } = this.screen;
    if (!typeOnPage(this.screen, text, this.viewNow(this.page).search !== undefined)) return;
    if (this.screen.search) this.isTouched = true;
    if (this.screen.search !== search) this.searched(this.page, this.screen.search);
    this.renderNow();
  }

  click(hitId: string): void {
    const { selectedIndex: before } = this.screen;
    if (!selectClicked(this.screen, hitId)) return;
    if (this.screen.selectedIndex !== before) {
      this.isTouched = true;
      this.selected(this.page, this.screen.selectedIndex);
    }
    this.press({ kind: 'key', name: 'return' }, 'choose');
  }

  escape(): void {
    const { search } = this.screen;
    if (escapeOnPage(this.screen)) {
      if (this.screen.search !== search) this.searched(this.page, this.screen.search);
      this.renderNow();
    } else if (this.isFilledIn(this.page) && !this.isDropping) {
      this.isDropping = true;
      this.say('Esc again drops what you filled in.');
    } else {
      if (this.isDropping) this.drop(this.page);
      this.isDropping = false;
      this.back();
    }
  }
}

/** The row a click is on. */
export function rowOfHit(hitId: string): number | undefined {
  const at = hitId.startsWith('page:') ? Number.parseInt(hitId.slice('page:'.length), 10) : Number.NaN;
  return Number.isInteger(at) ? at : undefined;
}

/** Selects the row a click is on, for Enter to do what it does; `false` when the click counts for none. */
export function selectClicked<Page, Visit>(screen: Pages<Page, Visit>, hitId: string): boolean {
  const at = rowOfHit(hitId);
  if (screen.editor || at === undefined) return false;
  screen.selectedIndex = at;
  // Where another row came to stand by itself, a click doesn't get here: `handleTerminalEvent` looks at the place that was clicked.
  screen.begunAt = undefined;
  // On a page that has only just been opened, no row that decides something has been read yet.
  screen.underSelection = { ...MOVED, since: screen.underSelection?.since ?? 0 };
  return true;
}
