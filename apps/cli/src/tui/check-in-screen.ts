/** A journal of the person's days as pages of the terminal app: write a check-in, read those there are to the oldest one, and delete one. */
import {
  CHECK_INS_MODULE,
  checkInTime,
  deleteCheckIn,
  loadCheckIns,
  saveCheckIn,
  whyNotDone,
  type CheckIn,
  type CheckInDraft,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { firstChars } from '@goodvibes/contracts';
import { withModule } from './modal-keys/loaders.ts';
import { dayOrTime, oneLine } from './modals/mail.ts';
import { askFirst, headed } from './page-parts.ts';
import { PagedRows } from './paged-rows.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { clipText } from './surface-kit.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'list' | 'new' }
  /** `written` is the same object as long as the page is open: its lines are kept for it. */
  | { readonly at: 'check-in'; readonly checkIn: CheckIn; readonly written: { readonly text: string } }
  | { readonly at: 'delete'; readonly checkIn: CheckIn };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const NOTHING_TYPED: CheckInDraft = { mood: '', note: '' };
/** More than fits into a row of the widest window. */
const ROW_CHARS = 200;
const MOOD_COLUMNS = 20;
/** In a smaller window a row has room for the note and the date only. */
const COLUMNS_FOR_MOOD = 60;
/** A longer mood is read above the note, where it scrolls. */
const MOOD_CHARS = 100;
/** Rows of the first page above the check-ins. */
const ABOVE = 1;

const inRow = (text: string): string => oneLine(firstChars(text, ROW_CHARS));

const isLongMood = ({ mood = '' }: CheckIn): boolean => mood.length > MOOD_CHARS;

class CheckInScreen extends PagesScreen<Page> {
  readonly name = 'Check-ins';
  private readonly list: PagedRows<CheckIn>;
  private draft = NOTHING_TYPED;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'list' });
    this.list = new PagedRows(({ limit, offset }) => loadCheckIns(this.callCheckIns, { limit, offset }), () => this.showList());
  }

  begin(): void {
    this.show();
    void this.list.reload();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'checkins') void this.list.reload();
  }

  private readonly callCheckIns: ProgramRpcCall = (method, params, options) => withModule(this.tui, CHECK_INS_MODULE, () => this.call(method, params, options));

  /** The list was read again: the check-in that is selected stays selected. */
  private showList(): boolean {
    const { path, selectedIndex } = this.screen;
    const at = path.length === 1 ? selectedIndex : path[0]!.selectedIndex;
    return this.follow((page) => page.at === 'list', at < ABOVE ? at : ABOVE + this.list.selectedIndex);
  }

  protected override selected(page: Page, index: number): void {
    if (page.at === 'list') this.list.select(index - ABOVE);
  }

  protected override isFilledIn(page: Page): boolean {
    return page.at === 'new' && `${this.draft.mood}${this.draft.note}`.trim() !== '';
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'list': return this.listView();
      case 'new': return this.newView();
      case 'check-in': return {
        title: 'What you wrote',
        lines: [{ text: [checkInTime(page.checkIn), isLongMood(page.checkIn) ? undefined : page.checkIn.mood].filter(Boolean).join(' · ') }],
        rows: [{ id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete', checkIn: page.checkIn }) }],
        written: page.written,
      };
      case 'delete': return askFirst({
        title: 'Delete this check-in?',
        about: `The check-in of ${checkInTime(page.checkIn)} is deleted for good.`,
        label: 'Delete it',
        back: () => this.back(),
        act: () => this.delete(page.checkIn),
      });
    }
  }

  /** The rows as they are on this day in a window of this width. Kept, because making thousands of them would hold up every key press. */
  private made = { as: '', rows: new WeakMap<CheckIn, Row>() };

  private rowsOf(checkIns: readonly CheckIn[]): readonly Row[] {
    const hasMoods = this.tui.getSize().cols >= COLUMNS_FOR_MOOD;
    const as = `${new Date().toDateString()} ${hasMoods}`;
    if (this.made.as !== as) this.made = { as, rows: new WeakMap() };
    const { rows } = this.made;
    return checkIns.map((checkIn) => {
      const { id, mood, note, createdAt } = checkIn;
      const row = rows.get(checkIn) ?? {
        id,
        label: inRow(note),
        right: [hasMoods && mood ? clipText(inRow(mood), MOOD_COLUMNS) : '', dayOrTime(createdAt)].filter(Boolean).join(' · '),
        run: () => this.open({ at: 'check-in', checkIn, written: { text: isLongMood(checkIn) ? `${mood}\n\n${note}` : note } }),
      };
      rows.set(checkIn, row);
      return row;
    });
  }

  private listView(): View {
    const { rows, total, problem } = this.list;
    return {
      title: '',
      lines: [
        ...(problem === undefined ? [] : [{ text: whyNotDone('The check-ins could not be loaded', problem), isWarning: true }]),
        ...(rows ? (total === 0 ? [{ text: 'What you write about your days stands here.' }] : []) : problem === undefined ? [{ text: 'Loading…' }] : []),
      ],
      rowsToCome: total - (rows?.length ?? 0),
      rows: [
        {
          id: 'new',
          label: 'New check-in',
          run: () => {
            this.draft = NOTHING_TYPED;
            this.open({ at: 'new' });
          },
        },
        ...headed(total === 1 ? '1 check-in' : `${total.toLocaleString()} check-ins`, this.rowsOf(rows ?? [])),
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.list.reload() }]),
      ],
    };
  }

  private newView(): View {
    const { mood, note } = this.draft;
    return {
      title: 'New check-in',
      lines: [],
      rows: [
        this.field({ id: 'mood', label: 'Mood', value: mood, help: 'Such as rested or tired, if you like.', whenEmpty: '' }, (text) => { this.draft = { ...this.draft, mood: text }; }),
        this.field({ id: 'note', label: 'Note', value: note, help: 'What today is about.', isLong: true }, (text) => { this.draft = { ...this.draft, note: text }; }),
        ...(note.trim() ? [{ id: 'save', label: 'Save it', decides: true, run: () => this.save() }] : []),
      ],
    };
  }

  private save(): void {
    const { draft } = this;
    this.work('Saving', async () => {
      await saveCheckIn(this.callCheckIns, draft);
      if (this.draft === draft) {
        this.draft = NOTHING_TYPED;
        if (!this.isOver() && this.page.at === 'new') this.back();
      }
      void this.list.reload();
      return 'Saved the check-in';
    });
  }

  private delete(checkIn: CheckIn): void {
    this.work('Deleting', async () => {
      await deleteCheckIn(this.callCheckIns, checkIn);
      const { page } = this;
      if (!this.isOver() && page.at === 'delete' && page.checkIn.id === checkIn.id) this.back(2);
      void this.list.reload();
      return 'Deleted the check-in';
    });
  }
}

export function openCheckInScreen(tui: TuiSessionState, actions: Actions): void {
  new CheckInScreen(tui, actions).begin();
}
