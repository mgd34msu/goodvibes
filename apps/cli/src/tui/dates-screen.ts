/** Dates to remember, with their gifts, and plans, as pages of the terminal app. */
import {
  acknowledgeReminder,
  addGift,
  changeGift,
  changePlan,
  comingOccasions,
  deleteGift,
  deletePlan,
  giftDraft,
  giftPrice,
  giftProblem,
  loadGifts,
  loadOccasions,
  loadReminders,
  noteRemindersShown,
  NEW_OCCASION,
  NEW_PLAN,
  newGift,
  OCCASION_KINDS,
  OCCASION_REMINDERS,
  occasionDay,
  occasionDraft,
  occasionProblem,
  planDays,
  planDraft,
  planProblem,
  REMINDERS_BY_ITSELF,
  reminderText,
  saveOccasion,
  savePlan,
  whenItComes,
  whyNotDone,
  whyNotLoaded,
  type GiftDraft,
  type Occasion,
  type OccasionDraft,
  type OccasionGift,
  type OccasionKind,
  type OccasionPlan,
  type OccasionReminder,
  type OccasionReminders,
  type Occasions,
  type PlanDraft,
} from '@goodvibes/client-runtime';
import { firstChars } from '@goodvibes/contracts';
import { withModule } from './modal-keys/loaders.ts';
import { failedNotice, failure } from './modals/notice.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'dates' | 'kind' | 'reminders' }
  | { readonly at: 'date' | 'delete-date'; readonly date: Occasion }
  /** Without a date a new one. The same goes for a gift and a plan. */
  | { readonly at: 'date-form'; readonly date?: Occasion | undefined }
  | { readonly at: 'gift' | 'delete-gift'; readonly date: Occasion; readonly gift: OccasionGift }
  | { readonly at: 'gift-form'; readonly date: Occasion; readonly gift?: OccasionGift | undefined }
  | { readonly at: 'plan' | 'delete-plan'; readonly plan: OccasionPlan }
  | { readonly at: 'plan-form'; readonly plan?: OccasionPlan | undefined };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const MODULE = 'mod-occasions';
const KINDS = Object.keys(OCCASION_KINDS) as readonly OccasionKind[];
const REMINDERS = Object.keys(OCCASION_REMINDERS) as readonly OccasionReminders[];

/** More than fits into a row of the widest window. */
const ROW_CHARS = 200;

const twoDigits = (text: string): string => text.padStart(2, '0');
const headed = (heading: string, rows: readonly Row[]): Row[] => rows.map((row, at) => (at === 0 ? { ...row, heading } : row));

class DatesScreen extends PagesScreen<Page> {
  readonly name = 'Dates';
  private all: Occasions | undefined;
  /** The reminders that are due and not acknowledged. */
  private due: readonly OccasionReminder[] = [];
  private problem: string | undefined;
  /** The gifts of the date that is open, once they were read. */
  private gifts: { readonly of: string; readonly gifts: readonly OccasionGift[] } | undefined;
  private draft: OccasionDraft = NEW_OCCASION;
  private draftOf: string | undefined;
  /** What was typed for a new date, while another one is being changed. The same goes for `newPlan`. */
  private newDate: OccasionDraft = NEW_OCCASION;
  private gift: GiftDraft = newGift();
  private plan: PlanDraft = NEW_PLAN;
  private planOf: string | undefined;
  private newPlan: PlanDraft = NEW_PLAN;

  constructor(tui: TuiSessionState, private readonly actions: Actions, private readonly wanted?: string | undefined) {
    super(tui, actions.renderNow, { at: 'dates' });
  }

  begin(): void {
    this.show();
    void this.load();
  }

  override onChanges(kind?: 'mail' | 'calendar' | 'dates'): void {
    if (kind === undefined || kind === 'dates') void this.load();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  private async load(): Promise<void> {
    const date = this.openDate();
    try {
      const [all, due, gifts] = await withModule(this.tui, MODULE, () => Promise.all([
        loadOccasions(this.client), loadReminders(this.client), date && loadGifts(this.client, date.id),
      ]));
      const isFirstLook = this.all === undefined;
      const mayMove = isFirstLook && !this.isTouched && this.screen.path.length === 1;
      this.keepingRows(() => {
        this.all = all;
        this.due = due;
        this.problem = undefined;
        if (date && gifts && this.openDate()?.id === date.id) this.gifts = { of: date.id, gifts };
      });
      const wanted = mayMove ? all.occasions.find(({ id }) => id === this.wanted) : undefined;
      if (wanted) this.openDatePage(wanted);
      else if (mayMove) this.beginAt(this.datesView().rows.findIndex(({ id }) => id === `due ${due[0]?.id}`));
      // The person has just opened it. Should it not get there, a device is told once more.
      if (isFirstLook && due.length > 0) noteRemindersShown(this.client, due).catch(() => {});
    } catch (err) {
      this.keepingRows(() => { this.problem = whyNotLoaded(err); });
    }
  }

  /** The date whose gifts are on one of the open pages. */
  private openDate(): Occasion | undefined {
    for (const { page } of this.screen.path) if (page.at === 'date') return page.date;
    return undefined;
  }

  private openDatePage(date: Occasion): void {
    if (this.gifts?.of !== date.id) this.gifts = undefined;
    this.open({ at: 'date', date });
    void loadGifts(this.client, date.id).then(
      (gifts) => {
        if (this.openDate()?.id === date.id) this.keepingRows(() => { this.gifts = { of: date.id, gifts }; });
      },
      (err: unknown) => { if (this.openDate()?.id === date.id) this.say(failure(err)); },
    );
  }

  /** Saves or deletes something and reads the dates again. `pages`: those that are over then. */
  private change(doing: string, pages: number, work: () => Promise<string>): void {
    const back = this.backFromHere(pages);
    this.work(doing, async () => {
      const said = await work();
      back();
      await this.load();
      return said;
    });
  }

  /** The date as it was read last. */
  private asItIsNow(date: Occasion): Occasion {
    return this.all?.occasions.find(({ id }) => id === date.id) ?? date;
  }

  private giftNow(gift: OccasionGift): OccasionGift {
    return this.gifts?.gifts.find(({ id }) => id === gift.id) ?? gift;
  }

  private planNow(plan: OccasionPlan): OccasionPlan {
    return this.all?.plans.find(({ id }) => id === plan.id) ?? plan;
  }

  protected override isFilledIn(page: Page): boolean {
    switch (page.at) {
      case 'date-form': return page.date !== undefined && !Bun.deepEquals(occasionDraft(this.asItIsNow(page.date)), this.draft);
      case 'plan-form': return page.plan !== undefined && !Bun.deepEquals(planDraft(this.planNow(page.plan)), this.plan);
      case 'gift-form': return page.gift ? !Bun.deepEquals(giftDraft(this.giftNow(page.gift)), this.gift) : `${this.gift.item}${this.gift.price}${this.gift.notes}` !== '';
      default: return false;
    }
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'dates': return this.datesView();
      case 'date': return this.dateView(this.asItIsNow(page.date));
      case 'date-form': return this.dateFormView(page.date);
      case 'kind': return this.choiceView('What it is', KINDS, OCCASION_KINDS, this.draft.kind, (kind) => { this.draft = { ...this.draft, kind }; });
      case 'reminders':
        return this.choiceView('When GoodVibes brings it up', REMINDERS, OCCASION_REMINDERS, this.draft.actionKind, (actionKind) => {
          this.draft = { ...this.draft, actionKind };
        });
      case 'delete-date': return this.deleteView(page.date.title, 'The gifts you noted for it go with it.', () => this.deleteDate(page.date));
      case 'gift': return this.giftView(page.date, this.giftNow(page.gift));
      case 'gift-form': return this.giftFormView(page.date, page.gift);
      case 'delete-gift': return this.deleteView(page.gift.item, undefined, () => this.deleteGift(page.gift));
      case 'plan': return this.planView(this.planNow(page.plan));
      case 'plan-form': return this.planFormView(page.plan);
      case 'delete-plan': return this.deleteView(page.plan.title, undefined, () => this.deletePlan(page.plan));
    }
  }

  private datesView(): View {
    const { all, problem } = this;
    const due = this.due.flatMap((reminder): Row[] => {
      const date = all?.occasions.find(({ id }) => id === reminder.id);
      return date ? [{ id: `due ${date.id}`, label: date.title, right: whenItComes(reminder), run: () => this.openDatePage(date) }] : [];
    });
    const dates = comingOccasions(all?.occasions ?? [], new Date()).map((date): Row => ({
      id: date.id, label: date.title, detail: OCCASION_KINDS[date.kind], right: occasionDay(date), run: () => this.openDatePage(date),
    }));
    const plans = (all?.plans ?? []).map((plan): Row => ({
      id: plan.id, label: plan.title, detail: [planDays(plan), plan.destination].filter(Boolean).join(' · '), run: () => this.open({ at: 'plan', plan }),
    }));
    return {
      title: '',
      lines: [
        ...(problem === undefined ? [] : [{ text: whyNotDone('The dates could not be loaded', problem), isWarning: true }]),
        ...(all === undefined && problem === undefined ? [{ text: 'Loading…' }] : []),
        ...(all && dates.length + plans.length === 0 ? [{ text: 'Birthdays and other dates GoodVibes should remind you of, and your plans, stand here.' }] : []),
      ],
      rows: [
        {
          id: 'new-date',
          label: 'New date',
          run: () => {
            // What was typed for a new date is kept until it is saved
            if (this.draftOf !== undefined) this.draft = this.newDate;
            this.draftOf = undefined;
            this.open({ at: 'date-form' });
          },
        },
        {
          id: 'new-plan',
          label: 'New plan',
          run: () => {
            if (this.planOf !== undefined) this.plan = this.newPlan;
            this.planOf = undefined;
            this.open({ at: 'plan-form' });
          },
        },
        ...headed('Coming Up', due),
        ...headed('Dates', dates),
        ...headed('Plans', plans),
      ],
    };
  }

  private dateView(date: Occasion): View {
    const gifts = this.gifts?.of === date.id ? this.gifts.gifts : undefined;
    const reminder = this.due.find(({ id }) => id === date.id);
    return {
      title: date.title,
      lines: [
        ...(reminder ? [{ text: reminderText(reminder) }] : []),
        { text: `${occasionDay(date)} · ${OCCASION_KINDS[date.kind]}` },
        { text: `GoodVibes brings it up: ${OCCASION_REMINDERS[date.actionKind].toLowerCase()}` },
        ...(gifts?.length === 0 ? [{ text: 'No gifts noted yet.' }] : []),
      ],
      rows: [
        ...(reminder ? [{
          id: 'got-it',
          label: 'Got it',
          detail: 'Takes this reminder away',
          decides: true,
          run: () => this.work('Saving', async () => {
            await acknowledgeReminder(this.client, reminder);
            await this.load();
            return `Took away the reminder of "${date.title}"`;
          }),
        }] : []),
        {
          id: 'change',
          label: 'Change it',
          run: () => {
            if (this.draftOf === undefined) this.newDate = this.draft;
            this.draft = occasionDraft(date);
            this.draftOf = date.id;
            this.open({ at: 'date-form', date });
          },
        },
        {
          id: 'gift',
          label: 'Add a gift',
          run: () => {
            this.gift = newGift();
            this.open({ at: 'gift-form', date });
          },
        },
        { id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete-date', date }) },
        ...headed('Gifts', (gifts ?? []).map((gift): Row => ({
          id: gift.id,
          label: gift.item,
          detail: [giftPrice(gift), firstChars(gift.notes ?? '', ROW_CHARS).replace(/\s+/g, ' ')].filter(Boolean).join(', '),
          right: String(gift.year),
          run: () => this.open({ at: 'gift', date, gift }),
        }))),
      ],
      ...(date.notes ? { written: { text: date.notes } } : {}),
    };
  }

  private fill(part: Partial<OccasionDraft>): void {
    this.draft = { ...this.draft, ...part };
  }

  private dateFormView(date: Occasion | undefined): View {
    const { draft } = this;
    const typedDay = (text: string): { readonly month: string; readonly day: string } | undefined => {
      const [, month = '', day = ''] = /^\s*(\d{1,2})[-/.](\d{1,2})\s*$/.exec(text) ?? [];
      return month && occasionProblem({ ...draft, title: '-', month, day }) === undefined ? { month: String(Number(month)), day: String(Number(day)) } : undefined;
    };
    const typed = draft.month && draft.day ? `${twoDigits(draft.month)}-${twoDigits(draft.day)}` : '';
    return {
      title: date ? `Change ${date.title}` : 'New date',
      lines: [],
      rows: [
        this.field({ id: 'title', label: 'Name', value: draft.title, help: 'Such as Birthday of Ann.' }, (title) => this.fill({ title })),
        {
          id: 'day',
          label: 'Day',
          detail: typed ? occasionDay({ month: Number(draft.month), day: Number(draft.day) }) : 'missing',
          run: () => this.edit({
            label: 'Day',
            help: 'The month and the day, such as 03-08.',
            before: typed,
            problemOf: (text) => (typedDay(text) ? undefined : 'Not a month and a day'),
            save: (_, text) => {
              const day = typedDay(text);
              if (day) this.fill(day);
              this.screen.editor = undefined;
              this.renderNow();
            },
          }),
        },
        { id: 'kind', label: 'Kind', detail: OCCASION_KINDS[draft.kind], run: () => this.open({ at: 'kind' }, KINDS.indexOf(draft.kind)) },
        {
          id: 'reminders',
          label: 'Brought up',
          detail: draft.actionKind ? OCCASION_REMINDERS[draft.actionKind] : REMINDERS_BY_ITSELF,
          run: () => this.open({ at: 'reminders' }, draft.actionKind ? REMINDERS.indexOf(draft.actionKind) : 0),
        },
        this.field({ id: 'notes', label: 'Notes', value: draft.notes, whenEmpty: '', isLong: true }, (notes) => this.fill({ notes })),
        { id: 'save', label: date ? 'Save' : 'Add it', decides: true, run: () => this.saveDate(date) },
      ],
    };
  }

  private saveDate(date: Occasion | undefined): void {
    const { draft } = this;
    const problem = occasionProblem(draft);
    if (problem !== undefined) {
      this.say(failedNotice(problem));
      return;
    }
    this.change('Saving', 1, async () => {
      await saveOccasion(this.client, draft, date?.id);
      if (this.draft === draft) this.draft = NEW_OCCASION;
      return `${date ? 'Changed' : 'Added'} "${draft.title.trim()}"`;
    });
  }

  private choiceView<T extends string>(
    title: string, all: readonly T[], names: Readonly<Record<T, string>>, chosen: T | undefined, choose: (one: T) => void,
  ): View {
    return {
      title,
      lines: [],
      rows: all.map((one) => ({
        id: one,
        label: names[one],
        ...(one === chosen ? { right: '✓' } : {}),
        run: () => {
          choose(one);
          this.back();
        },
      })),
    };
  }

  private deleteView(title: string, line: string | undefined, run: () => void): View {
    return {
      title: `Delete ${title}?`,
      lines: line ? [{ text: line }] : [],
      rows: [{ id: 'keep', label: 'Keep it', run: () => this.back() }, { id: 'delete', label: 'Delete', isDanger: true, decides: true, run }],
    };
  }

  private deleteDate(date: Occasion): void {
    this.change('Deleting', 2, async () => {
      await this.call('occasions.delete', { id: date.id });
      return `Deleted "${date.title}"`;
    });
  }

  private giftView(date: Occasion, gift: OccasionGift): View {
    const price = giftPrice(gift);
    return {
      title: gift.item,
      lines: [{ text: `For ${date.title}, ${gift.year}` }, ...(price ? [{ text: price }] : [])],
      rows: [
        {
          id: 'change',
          label: 'Change it',
          run: () => {
            this.gift = giftDraft(gift);
            this.open({ at: 'gift-form', date, gift });
          },
        },
        { id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete-gift', date, gift }) },
      ],
      ...(gift.notes ? { written: { text: gift.notes } } : {}),
    };
  }

  private giftFormView(date: Occasion, before: OccasionGift | undefined): View {
    const { gift } = this;
    const fill = (part: keyof GiftDraft) => (text: string): void => { this.gift = { ...this.gift, [part]: text }; };
    return {
      title: before ? `Change ${before.item}` : `Gift for ${date.title}`,
      lines: [],
      rows: [
        this.field({ id: 'item', label: 'Gift', value: gift.item }, fill('item')),
        this.field({ id: 'year', label: 'Year', value: gift.year }, fill('year')),
        this.field({ id: 'price', label: 'Price in dollars', value: gift.price, whenEmpty: '' }, fill('price')),
        this.field({ id: 'notes', label: 'Notes', value: gift.notes, whenEmpty: '', isLong: true }, fill('notes')),
        {
          id: 'save',
          label: before ? 'Save' : 'Add it',
          run: () => {
            const problem = giftProblem(gift);
            if (problem !== undefined) {
              this.say(failedNotice(problem));
              return;
            }
            this.change('Saving', 1, async () => {
              if (before) await changeGift(this.client, before, gift);
              else await addGift(this.client, date.id, gift);
              return `${before ? 'Changed' : 'Noted'} "${gift.item}"`;
            });
          },
        },
      ],
    };
  }

  private deleteGift(gift: OccasionGift): void {
    this.change('Deleting', 2, async () => {
      await deleteGift(this.client, gift);
      return `Deleted "${gift.item}"`;
    });
  }

  private planView(plan: OccasionPlan): View {
    return {
      title: plan.title,
      lines: [{ text: planDays(plan) }, ...(plan.destination ? [{ text: plan.destination }] : [])],
      rows: [
        {
          id: 'change',
          label: 'Change it',
          run: () => {
            if (this.planOf === undefined) this.newPlan = this.plan;
            this.plan = planDraft(plan);
            this.planOf = plan.id;
            this.open({ at: 'plan-form', plan });
          },
        },
        { id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete-plan', plan }) },
      ],
      ...(plan.notes ? { written: { text: plan.notes } } : {}),
    };
  }

  private planFormView(before: OccasionPlan | undefined): View {
    const { plan } = this;
    const fill = (part: keyof PlanDraft) => (text: string): void => { this.plan = { ...this.plan, [part]: text }; };
    const day = (part: 'first' | 'last', label: string, whenEmpty: string): Row => ({
      ...this.field({ id: part, label, value: plan[part], whenEmpty }, fill(part)),
      run: () => this.edit({
        label,
        help: 'Such as 2027-03-08.',
        before: plan[part],
        problemOf: (text) => (text.trim() === '' || /^\d{4}-\d\d-\d\d$/.test(text.trim()) && !Number.isNaN(Date.parse(text.trim())) ? undefined : 'Not a date'),
        save: (_, text) => {
          fill(part)(text.trim());
          this.screen.editor = undefined;
          this.renderNow();
        },
      }),
    });
    return {
      title: before ? `Change ${before.title}` : 'New plan',
      lines: [],
      rows: [
        this.field({ id: 'title', label: 'Name', value: plan.title, help: 'Such as Autumn in Kyoto.' }, fill('title')),
        day('first', 'First day', 'missing'),
        day('last', 'Last day', 'the same'),
        this.field({ id: 'destination', label: 'Where to', value: plan.destination, whenEmpty: '' }, fill('destination')),
        this.field({ id: 'notes', label: 'Notes', value: plan.notes, whenEmpty: '', isLong: true }, fill('notes')),
        {
          id: 'save',
          label: before ? 'Save' : 'Add it',
          run: () => {
            const problem = planProblem(plan);
            if (problem !== undefined) {
              this.say(failedNotice(problem));
              return;
            }
            this.change('Saving', 1, async () => {
              if (before) await changePlan(this.client, this.planNow(before), plan);
              else await savePlan(this.client, plan);
              if (this.plan === plan) this.plan = NEW_PLAN;
              return `${before ? 'Changed' : 'Added'} "${plan.title}"`;
            });
          },
        },
      ],
    };
  }

  private deletePlan(plan: OccasionPlan): void {
    this.change('Deleting', 2, async () => {
      await deletePlan(this.client, plan);
      return `Deleted "${plan.title}"`;
    });
  }
}

/** Shows all of them, or the page of the one with this id. */
export function openDatesScreen(tui: TuiSessionState, actions: Actions, dateId?: string): void {
  new DatesScreen(tui, actions, dateId).begin();
}
