/** What GoodVibes knows about the person as pages of the terminal app: name, address and time zone, and the notes, each of which the agent is told or not. */
import {
  addOwnerNote,
  deleteOwnerNote,
  loadOwnerDetails,
  loadOwnerNotes,
  NOTE_ABOUT,
  NOTE_TOLD,
  otherClockText,
  OWNER_DETAILS_TOLD,
  OWNER_MODULE,
  saveOwnerDetails,
  undoOwnerNoteChange,
  whyNotDone,
  whyNotLoaded,
  type NoteAbout,
  type OwnerDetails,
  type OwnerDetailsChange,
  type OwnerNote,
  type OwnerNoteDraft,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { firstChars } from '@goodvibes/contracts';
import { withModule } from './modal-keys/loaders.ts';
import { dayOrTime, oneLine } from './modals/mail.ts';
import { askFirst, headed, KeptRows } from './page-components.ts';
import { PagedRows } from './paged-list.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { clipText } from './surface-kit.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'you' | 'new' | 'kind' | 'told' }
  /** `written` is the same object as long as the page is open: its lines are kept for it. */
  | { readonly at: 'note'; readonly note: OwnerNote; readonly written: { readonly text: string } }
  | { readonly at: 'delete'; readonly note: OwnerNote };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const NEW_NOTE: OwnerNoteDraft = { section: 'preferences', text: '', disclosure: 'auto' };
const KINDS = Object.keys(NOTE_ABOUT) as readonly NoteAbout[];
const TOLD = Object.keys(NOTE_TOLD) as ReadonlyArray<OwnerNoteDraft['disclosure']>;
/** More than fits into a row of the widest window. */
const ROW_CHARS = 200;
/** So much of a note tells which one is about to be deleted. */
const ASKED_COLUMNS = 120;
/** In a smaller window a row has room for the note only. */
const COLUMNS_FOR_KIND = 60;
/** Rows of the first page above the notes, when the details could be loaded. */
const ABOVE = 5;

const inRow = (text: string): string => oneLine(firstChars(text, ROW_CHARS));

const isTold = ({ disclosure }: OwnerNote): string => (disclosure === 'open' ? 'the agent is told' : 'the agent is not told');

class AboutYouScreen extends PagesScreen<Page> {
  readonly name = 'About You';
  private details: OwnerDetails | undefined;
  private problem: string | undefined;
  private readonly notes: PagedRows<OwnerNote>;
  private draft = NEW_NOTE;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'you' });
    this.notes = new PagedRows(({ limit, offset }) => loadOwnerNotes(this.callOwner, { limit, offset }), () => this.showNotes());
  }

  begin(): void {
    this.show();
    this.load();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'owner') this.load();
  }

  private readonly callOwner: ProgramRpcCall = (method, params, options) => withModule(this.tui, OWNER_MODULE, () => this.call(method, params, options));

  private load(): void {
    void this.notes.reload();
    void loadOwnerDetails(this.callOwner).then(
      (details) => this.take(details),
      (err: unknown) => this.keepingRows(() => { this.problem = whyNotLoaded(err); }),
    );
  }

  private take(details: OwnerDetails): void {
    this.keepingRows(() => {
      this.details = details;
      this.problem = undefined;
    });
  }

  private get above(): number {
    return this.problem === undefined ? ABOVE : ABOVE + 1;
  }

  /** The notes were read again: the one that is selected stays selected. */
  private showNotes(): boolean {
    const { above, screen: { path, selectedIndex } } = this;
    const at = path.length === 1 ? selectedIndex : path[0]!.selectedIndex;
    return this.follow((page) => page.at === 'you', at < above ? at : above + this.notes.selectedIndex);
  }

  protected override selected(page: Page, index: number): void {
    if (page.at === 'you') this.notes.select(index - this.above);
  }

  protected override isFilledIn(page: Page): boolean {
    return page.at === 'new' && this.draft.text.trim() !== '';
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'you': return this.youView();
      case 'new': return this.newView();
      case 'kind': return {
        title: 'What the note is about',
        lines: [],
        rows: KINDS.map((section) => this.choice(section, NOTE_ABOUT[section], section === this.draft.section, { section })),
      };
      case 'told': return {
        title: 'Tell the agent',
        lines: [{ text: 'What the agent is told goes along with every message.' }],
        rows: TOLD.map((disclosure) => this.choice(disclosure, NOTE_TOLD[disclosure], disclosure === this.draft.disclosure, { disclosure })),
      };
      case 'note': return {
        title: 'Note about you',
        lines: [{ text: `${NOTE_ABOUT[page.note.section]} · ${isTold(page.note)} · ${dayOrTime(page.note.createdAt)}` }],
        rows: [{ id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete', note: page.note }) }],
        written: page.written,
      };
      case 'delete': return askFirst({
        title: 'Delete this note?',
        about: clipText(inRow(page.note.text), ASKED_COLUMNS),
        label: 'Delete it',
        back: () => this.back(),
        act: () => this.delete(page.note),
      });
    }
  }

  private choice(id: string, label: string, isChosen: boolean, chosen: Partial<OwnerNoteDraft>): Row {
    return {
      id,
      label,
      ...(isChosen ? { right: '✓' } : {}),
      run: () => {
        this.draft = { ...this.draft, ...chosen };
        this.back();
      },
    };
  }

  private readonly kept = new KeptRows<OwnerNote>();

  /** The rows as they are in a window of this width. */
  private rowsOf(notes: readonly OwnerNote[]): readonly Row[] {
    const hasKinds = this.tui.getSize().cols >= COLUMNS_FOR_KIND;
    return this.kept.of(notes, String(hasKinds), (note) => ({
      id: note.id,
      label: inRow(note.text),
      ...(hasKinds ? { right: `${NOTE_ABOUT[note.section]}${note.disclosure === 'open' ? ' · told' : ''}` } : {}),
      run: () => this.open({ at: 'note', note, written: { text: note.text } }),
    }));
  }

  private youView(): View {
    const { details, problem } = this;
    const { rows, total, problem: notesProblem } = this.notes;
    const otherClock = details && otherClockText(details);
    const whenEmpty = details ? 'not entered' : '';
    const again: Row = { id: 'again', label: 'Try again', run: () => this.load() };
    return {
      title: '',
      lines: [
        { text: OWNER_DETAILS_TOLD },
        ...(otherClock === undefined ? [] : [{ text: otherClock }]),
        ...(problem === undefined ? [] : [{ text: whyNotDone('Your details could not be loaded', problem), isWarning: true }]),
        ...(notesProblem === undefined || notesProblem === problem ? [] : [{ text: whyNotDone('The notes about you could not be loaded', notesProblem), isWarning: true }]),
        ...(problem === undefined && notesProblem === undefined && !(details && rows) ? [{ text: 'Loading…' }] : []),
      ],
      rowsToCome: total - (rows?.length ?? 0),
      rows: [
        ...(problem === undefined ? [] : [again]),
        ...headed('You', [
          this.detail('displayName', { label: 'Name', whenEmpty }),
          this.detail('email', { label: 'Email', help: 'Invitations in your calendar are answered with it.', whenEmpty }),
          this.detail('timezone', { label: 'Time zone', help: 'Such as Europe/Berlin. Empty: the one of the computer GoodVibes runs on.', whenEmpty }),
        ]),
        {
          id: 'new',
          heading: 'Notes about you',
          label: 'New note',
          run: () => {
            this.draft = NEW_NOTE;
            this.open({ at: 'new' });
          },
        },
        { id: 'undo', label: 'Undo the last change', run: () => this.undo() },
        ...headed(total === 1 ? '1 note' : `${total.toLocaleString()} notes`, this.rowsOf(rows ?? [])),
        ...(problem === undefined && notesProblem !== undefined ? [again] : []),
      ],
    };
  }

  /** A detail is saved as soon as it is entered; an empty one is taken out. */
  private detail(part: Exclude<keyof OwnerDetailsChange, 'bio' | 'links'>, about: { readonly label: string; readonly help?: string; readonly whenEmpty: string }): Row {
    const value = this.details?.[part] ?? '';
    return this.field({ id: part, value, ...about }, (text) => {
      if (text === value) return;
      this.work('Saving', async () => {
        this.take(await saveOwnerDetails(this.callOwner, { [part]: text }));
        return `${text ? 'Saved' : 'Took out'} your ${about.label.toLowerCase()}`;
      });
    });
  }

  private newView(): View {
    const { section, text, disclosure } = this.draft;
    const isAddress = section === 'addresses';
    return {
      title: 'New note',
      lines: [],
      rows: [
        this.field({ id: 'text', label: 'Note', value: text, help: 'Something about you.', isLong: true }, (typed) => { this.draft = { ...this.draft, text: typed }; }),
        { id: 'kind', label: 'About', detail: NOTE_ABOUT[section], run: () => this.open({ at: 'kind' }) },
        {
          id: 'told',
          label: 'Tell the agent',
          detail: isAddress ? `${NOTE_TOLD.closed}, as it is an address` : NOTE_TOLD[disclosure],
          ...(isAddress ? {} : { run: () => this.open({ at: 'told' }) }),
        },
        ...(text.trim() ? [{ id: 'save', label: 'Save it', decides: true, run: () => this.save() }] : []),
      ],
    };
  }

  private save(): void {
    const { draft } = this;
    this.work('Saving', async () => {
      const { said } = await addOwnerNote(this.callOwner, draft);
      if (this.draft === draft) {
        this.draft = NEW_NOTE;
        if (!this.isOver() && this.page.at === 'new') this.back();
      }
      void this.notes.reload();
      return said;
    });
  }

  private undo(): void {
    this.work('Undoing', async () => {
      const { said } = await undoOwnerNoteChange(this.callOwner);
      void this.notes.reload();
      return said;
    });
  }

  private delete(note: OwnerNote): void {
    this.work('Deleting', async () => {
      await deleteOwnerNote(this.callOwner, note.id);
      const { page } = this;
      if (!this.isOver() && page.at === 'delete' && page.note.id === note.id) this.back(2);
      void this.notes.reload();
      return 'Deleted the note';
    });
  }
}

export function openAboutYouScreen(tui: TuiSessionState, actions: Actions): void {
  new AboutYouScreen(tui, actions).begin();
}
