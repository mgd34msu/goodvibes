/** The user's profile as pages of the terminal app: their name and links, and what all programs on all their computers were used for so far. */
import { loadOwnerDetails, OWNER_MODULE, saveOwnerDetails, whyNotDone, whyNotLoaded, type OwnerDetails, type OwnerDetailsChange, type ProgramRpcCall } from '@goodvibes/client-runtime';
import {
  ACTIVITY_VIEW_NAMES, ACTIVITY_VIEWS, activityCalendar, activityFacts, activityInsights, joinActivity, usageMachineLine, WEEKS_IN_YEAR,
  type ActivityView, type JoinedActivity, type UsageFact, type UsageMachine,
} from '@goodvibes/client-runtime/usage-activity';
import { linkAddress, linkName } from '@goodvibes/contracts/owner-profile';
import { terminalTimeZone } from '../usage-text.ts';
import { withModule } from './modal-keys/loaders.ts';
import { CHART_SHADES } from './modals/pages.ts';
import { headed, openInBrowser } from './page-components.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { computeModalFrameLayout } from './surface-kit.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';
import { followMachines, machinesOf } from './usage-screen.ts';
import { getDisplayWidth } from './width.ts';

type Page =
  | { readonly at: 'profile' | 'links' }
  | { readonly at: 'link'; readonly link: string };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const TOP_PLUGINS = 5;
const NOTHING = '·';
/** Their names, of which every second one is enough. */
const WEEKDAYS = ['', 'Mon', '', 'Wed', '', 'Fri', ''] as const;
const WEEKDAY_COLUMNS = 4;
const LINK_HELP = 'Such as github.com/name.';

const shadeOf = (level: number): string => (level === 0 ? NOTHING : CHART_SHADES[level - 1]!);

/** One below the other, with what they say beside their names. */
function factLines(facts: readonly UsageFact[]): string[] {
  const names = Math.max(...facts.map(({ name }) => getDisplayWidth(name)));
  const values = Math.max(...facts.map(({ value }) => value.length));
  return facts.map(({ name, value, remark }) => `${name}${' '.repeat(names - getDisplayWidth(name) + 3)}${remark ? `${value.padEnd(values)}   ${remark}` : value}`);
}

/** A column for each week, as many as there is room for, and two characters wide where the whole year fits that way. */
function calendarLines(activity: JoinedActivity, view: ActivityView, now: number, width: number): string[] {
  const room = width - WEEKDAY_COLUMNS;
  const step = room >= WEEKS_IN_YEAR * 2 ? 2 : 1;
  const weeks = activityCalendar(activity, view, now, Math.max(4, Math.min(WEEKS_IN_YEAR, room)));
  let months = '';
  weeks.forEach(({ month }, week) => { if (month) months = `${months.padEnd(week * step)}${month}`; });
  return [
    `${' '.repeat(WEEKDAY_COLUMNS)}${months}`,
    ...WEEKDAYS.map((name, day) => `${name.padEnd(WEEKDAY_COLUMNS)}${weeks.map(({ days }) => (days[day] ? shadeOf(days[day].level).padEnd(step) : '')).join('')}`.trimEnd()),
    '',
    `Less ${[0, 1, 2, 3, 4].map(shadeOf).join(' ')} More`,
  ];
}

class ProfileScreen extends PagesScreen<Page> {
  readonly name = 'Profile';
  private details: OwnerDetails | undefined;
  private problem: string | undefined;
  private machines: readonly UsageMachine[] = [];
  private activity: JoinedActivity | undefined;
  private now = Date.now();
  private shows: ActivityView = 'daily';

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'profile' });
  }

  begin(): void {
    const { activities } = this.tui;
    this.show();
    const stop = activities.subscribe(() => {
      if (!this.isOver()) {
        this.showActivity();
        return;
      }
      stop();
      if (!(this.tui.activeWorkspaceModal instanceof ProfileScreen)) activities.close();
    });
    this.load();
    this.askAll();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'owner') this.load();
    if (kind === undefined) this.askAll();
    else if (kind === 'machines') this.lookForMachines();
  }

  /** The figures have nothing to do with the module, and what is saved switches it on again. */
  protected override isOf(): boolean {
    return false;
  }

  private readonly callOwner: ProgramRpcCall = (method, params, options) => withModule(this.tui, OWNER_MODULE, () => this.call(method, params, options));

  private load(): void {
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

  private askAll(): void {
    this.ask(machinesOf(this.tui));
    this.lookForMachines();
  }

  /** The cluster may say that a machine sleeps or has come back. */
  private lookForMachines(): void {
    followMachines(this.tui, () => this.machines, (machines) => { if (!this.isOver()) this.ask(machines); });
  }

  private ask(machines: readonly UsageMachine[]): void {
    this.machines = machines;
    this.now = Date.now();
    this.tui.activities.show(machines, { timeZone: terminalTimeZone() });
  }

  private showActivity(): void {
    this.activity = joinActivity(this.tui.activities.states(), terminalTimeZone());
    this.renderNow();
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'profile': return this.profileView();
      case 'links': return this.linksView();
      case 'link': return this.linkView(page.link);
    }
  }

  private get links(): readonly string[] {
    return this.details?.links ?? [];
  }

  private profileView(): View {
    const { details, problem, shows } = this;
    const states = this.tui.activities.states();
    const whenEmpty = details ? 'not entered' : '';
    return {
      title: '',
      lines: [
        ...(problem === undefined ? [] : [{ text: whyNotDone('Your name and links could not be loaded', problem), isWarning: true }]),
        ...(problem === undefined && !details ? [{ text: 'Loading…' }] : []),
        ...states.filter(({ status }) => status !== 'done').map((state) => ({ text: `${states.length > 1 ? state.name : 'The figures'}: ${usageMachineLine(state)}` })),
      ],
      rows: [
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => this.load() }]),
        this.detail('displayName', { label: 'Name', whenEmpty }),
        this.detail('bio', { label: 'About you', whenEmpty, isLong: true }),
        { id: 'links', label: 'Links', detail: this.links.map((link) => linkName(link)).join(' · ') || whenEmpty, run: () => this.open({ at: 'links' }) },
        {
          id: 'view',
          label: 'Token activity',
          detail: ACTIVITY_VIEW_NAMES[shows],
          run: () => {
            this.shows = ACTIVITY_VIEWS[(ACTIVITY_VIEWS.indexOf(shows) + 1) % ACTIVITY_VIEWS.length]!;
            this.renderNow();
          },
        },
      ],
      written: { text: this.figures(), isChart: true },
    };
  }

  private drawn: { readonly activity: JoinedActivity; readonly as: string; readonly text: string } | undefined;

  /** They are kept, for every key press draws the page again. */
  private figures(): string {
    const { activity, shows, now } = this;
    if (!activity) return '';
    const { cols, rows } = this.tui.getSize();
    const width = computeModalFrameLayout(cols, rows).innerWidth;
    const as = `${shows} ${now} ${width}`;
    if (this.drawn?.activity !== activity || this.drawn.as !== as) {
      const plugins = activity.plugins.slice(0, TOP_PLUGINS).map(({ name, count }) => ({ name, value: `${count.toLocaleString()} ${count === 1 ? 'call' : 'calls'}` }));
      this.drawn = {
        activity,
        as,
        text: [
          ...calendarLines(activity, shows, now, width),
          '',
          ...factLines(activityFacts(activity, now)),
          '',
          ...factLines(activityInsights(activity)),
          ...(plugins.length > 0 ? ['', 'Top plugins', ...factLines(plugins).map((line) => `  ${line}`)] : []),
        ].join('\n'),
      };
    }
    return this.drawn.text;
  }

  /** A detail is saved as soon as it is entered; an empty one is taken out. */
  private detail(part: 'displayName' | 'bio', about: { readonly label: string; readonly whenEmpty: string; readonly isLong?: boolean }): Row {
    const value = this.details?.[part] ?? '';
    return this.field({ id: part, value, ...about }, (typed) => {
      const text = typed.trim();
      if (text !== value) this.save({ [part]: text }, `${text ? 'Saved' : 'Took out'} ${part === 'bio' ? 'the text about you' : 'your name'}`);
    });
  }

  private save(changed: OwnerDetailsChange, said: string, after?: () => void): void {
    this.work('Saving', async () => {
      this.take(await saveOwnerDetails(this.callOwner, changed));
      after?.();
      return said;
    });
  }

  private linksView(): View {
    return {
      title: 'Links',
      lines: [],
      rows: [
        this.linkField({ id: 'add', label: 'Add a link', value: '' }, (link) => this.save({ links: [...this.links, link] }, 'Added the link')),
        ...headed('Your links', this.links.map((link, index) => ({ id: `${index} ${link}`, label: linkName(link), detail: link, run: () => this.open({ at: 'link', link }) }))),
      ],
    };
  }

  private linkView(link: string): View {
    const { links } = this;
    return {
      title: linkName(link),
      lines: [{ text: link }],
      rows: [
        { id: 'open', label: 'Open it in the browser', run: () => openInBrowser(this.tui, link, (notice) => this.say(notice)) },
        this.linkField({ id: 'change', label: 'Change it', value: link }, (typed) => {
          this.save({ links: links.map((other) => (other === link ? typed : other)) }, 'Changed the link', this.backFromHere());
        }),
        { id: 'remove', label: 'Remove it', isDanger: true, run: () => this.save({ links: links.filter((other) => other !== link) }, 'Removed the link', this.backFromHere()) },
      ],
    };
  }

  private linkField(field: { readonly id: string; readonly label: string; readonly value: string }, save: (address: string) => void): Row {
    const { value } = field;
    return this.field({
      ...field, whenEmpty: '', help: LINK_HELP, problemOf: (text) => (text.trim() === '' || linkAddress(text) !== undefined ? undefined : 'This is no web address.'),
    }, (text) => {
      const address = linkAddress(text);
      if (address !== undefined && address !== value) save(address);
    });
  }
}

export function openProfileScreen(tui: TuiSessionState, actions: Actions): void {
  new ProfileScreen(tui, actions).begin();
}
