/** Issues on Linear as pages of the terminal app: those of all teams or of one, those the user looks for, and a new one. */
import {
  changeLinearStatus,
  createLinearIssue,
  filledIn,
  LINEAR_SIGN_IN,
  linearTeamOf,
  loadsByItself,
  readLinearIssues,
  readLinearStatuses,
  readLinearTeams,
  readNamesInEnvironment,
  refusalOf,
  storeKeys,
  whyNotDone,
  type IssueStatusChoice,
  type LinearIssue,
  type LinearTeam,
  type NewLinearIssue,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { firstChars } from '@goodvibes/contracts';
import { IssueStatuses } from './issue-statuses.ts';
import { withModule } from './modal-keys/loaders.ts';
import { failedNotice } from './modals/notice.ts';
import { AFTER_STATUS, headed, issuePage, ROW_CHARS, signInRows } from './page-components.ts';
import { READ_AHEAD } from './paged-list.ts';
import { PagesScreen, type ChangeKind, type Row, type View } from './pages.ts';
import { failureOf, ServiceList, warned, type Failure } from './service-list.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'start' | 'whose' | 'new' | 'team' | 'signIn' }
  | { readonly at: 'item'; readonly item: LinearIssue }
  | { readonly at: 'status'; readonly item: LinearIssue; readonly statuses: IssueStatuses };
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const MODULE = 'tracker-linear';

/** The teams, once they are read. */
interface Teams {
  known?: readonly LinearTeam[];
  failure?: Failure;
}

const teamName = ({ name, key }: LinearTeam): string => `${name} (${key})`;

class LinearScreen extends PagesScreen<Page> {
  readonly name = 'Issues on Linear';
  /** The team whose issues are shown; missing for those of all teams. */
  private shownTeam: LinearTeam | undefined;
  private lookedFor = '';
  private list: ServiceList<LinearIssue>;
  private teams: Teams = {};
  private typed: NewLinearIssue = { title: '' };
  private signIn: Readonly<Record<string, string>> = {};
  private inEnvironment: readonly string[] = [];

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'start' });
    this.list = this.readList();
  }

  begin(): void {
    this.show();
    // The list has asked for its first page already.
    this.asks(MODULE);
    this.readTeams();
    void readNamesInEnvironment(this.call).then((names) => this.keepingRows(() => { this.inEnvironment = names; }));
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  private readonly ask: ProgramRpcCall = (method, params, options) => (
    withModule(this.tui, MODULE, () => this.call(method, params, options))
  );

  private readList(): ServiceList<LinearIssue> {
    const { shownTeam, lookedFor: words } = this;
    const what = words ? 'Issues found' : 'Issues';
    return new ServiceList(
      shownTeam ? `${what} ${words ? 'in' : 'of'} ${shownTeam.name}` : what,
      (cursor) => readLinearIssues(this.ask, { teamKey: shownTeam?.key ?? '', words }, cursor),
      (change) => this.keepingRows(change),
    );
  }

  private look(searched: string): void {
    this.lookedFor = searched.trim();
    this.list = this.readList();
    this.renderNow();
  }

  private readTeams(): void {
    const teams: Teams = {};
    this.teams = teams;
    readLinearTeams(this.ask).then(
      (known) => this.keepingRows(() => { teams.known = known; }),
      (err: unknown) => this.keepingRows(() => { teams.failure = failureOf(err); }),
    );
    this.renderNow();
  }

  /** Once the service is back, what could not be loaded without it is loaded. */
  override onChanges(kind?: ChangeKind): void {
    if (kind !== undefined) return;
    if (loadsByItself(this.list.failure?.problem ?? '')) this.list.goOn();
    if (loadsByItself(this.teams.failure?.problem ?? '')) this.readTeams();
    if (this.page.at === 'status') this.page.statuses.onServiceBack();
  }

  protected override selected(page: Page, index: number): void {
    if (page.at === 'start' && this.list.rest === 'more' && index >= this.startView().rows.length - READ_AHEAD) this.list.goOn();
  }

  protected override isFilledIn({ at }: Page): boolean {
    if (at === 'new') return this.typed.title !== '';
    return at === 'signIn' && Object.values(this.signIn).some(Boolean);
  }

  protected override drop({ at }: Page): void {
    if (at === 'signIn') this.signIn = {};
  }

  protected view(page: Page): View<unknown> {
    switch (page.at) {
      case 'start': return this.startView();
      case 'whose': return this.whoseView();
      case 'item': {
        const item = this.list.items.find(({ id }) => id === page.item.id) ?? page.item;
        const { identifier: key, title, state, url } = item;
        return issuePage(this.tui, { key, title, state, url }, (notice) => this.say(notice), () => this.open({
          at: 'status', item, statuses: new IssueStatuses(key, () => readLinearStatuses(this.ask, item), (change) => this.keepingRows(change)),
        }));
      }
      case 'status': return page.statuses.view((choice) => this.changeStatus(page.item, choice));
      case 'new': return this.newView();
      case 'team': return this.teamView();
      case 'signIn': return this.signInView();
    }
  }

  private startView(): View<unknown> {
    const { list, shownTeam, lookedFor: searched, teams: { known = [] } } = this;
    const needsSignIn = list.failure?.code === 'SIGN_IN_NEEDED';
    const signIn: Row<unknown> = { id: 'signIn', label: 'Sign-in…', run: () => this.open({ at: 'signIn' }) };
    return {
      title: '',
      lines: list.lines(searched ? 'No issue fits.' : 'There are no issues.'),
      rows: [
        ...(needsSignIn ? [signIn] : []),
        { id: 'new', label: 'New issue…', run: () => this.openNew() },
        { id: 'search', label: 'Search…', detail: searched || undefined, run: () => this.askWhatFor() },
        ...(searched ? [{ id: 'every', label: 'Show all issues', run: () => this.look('') }] : []),
        ...(known.length > 1 ? [{
          id: 'whose',
          label: 'Whose issues',
          detail: shownTeam ? teamName(shownTeam) : 'of all teams',
          run: () => this.open({ at: 'whose' }, 1 + known.findIndex(({ id }) => id === shownTeam?.id)),
        }] : []),
        ...(needsSignIn ? [] : [signIn]),
        ...headed(list.items.length > 0 ? `${list.label} (${list.count})` : list.label, list.rows((item) => ({
          id: `issue:${item.id}`,
          label: `${item.identifier} ${firstChars(item.title, ROW_CHARS)}`,
          right: item.state,
          run: () => this.open({ at: 'item', item }, AFTER_STATUS),
        }))),
      ],
    };
  }

  private askWhatFor(): void {
    this.edit({
      label: 'Search for issues on Linear',
      help: 'Words from the title or the text, or the number of an issue as ENG-12.',
      before: this.lookedFor,
      enter: 'search',
      save: (_, text) => {
        this.screen.editor = undefined;
        this.look(text);
      },
    });
  }

  private whoseView(): View<unknown> {
    const choose = (team: LinearTeam | undefined): Row<unknown> => ({
      id: team?.id ?? '',
      label: team ? teamName(team) : 'Of all teams',
      right: team?.id === this.shownTeam?.id ? 'chosen' : undefined,
      run: () => {
        this.back();
        this.shownTeam = team;
        this.list = this.readList();
        this.renderNow();
      },
    });
    return { title: 'Whose issues', lines: [], rows: [undefined, ...this.teams.known ?? []].map(choose) };
  }

  private changeStatus(item: LinearIssue, choice: IssueStatusChoice): void {
    const { list } = this;
    const back = this.backFromHere();
    this.work('Changing the status', async () => {
      await changeLinearStatus(this.ask, item, choice);
      list.replace({ ...item, state: choice.status });
      back();
      return `The status of ${item.identifier} is now ${choice.status}`;
    });
  }

  private openNew(): void {
    // The next issue is often one for the same team.
    this.typed = { team: this.shownTeam?.id ?? this.typed.team, title: '' };
    this.open({ at: 'new' });
    if (!this.teams.known) this.readTeams();
  }

  private newView(): View<unknown> {
    const { typed, teams: { known, failure } } = this;
    const team = known && linearTeamOf(known, typed.team);
    return {
      title: 'New issue on Linear',
      lines: failure
        ? warned(whyNotDone('The teams could not be loaded', failure.problem))
        : known?.length === 0 ? warned('Linear shows no team for this key.') : [],
      rows: [
        {
          id: 'team',
          label: 'Team',
          detail: team ? teamName(team) : failure ? 'not loaded' : known ? 'missing' : 'Loading…',
          run: () => { if (known && known.length > 0) this.open({ at: 'team' }, Math.max(0, known.findIndex(({ id }) => id === team?.id))); },
        },
        this.field({ id: 'title', label: 'Title', value: typed.title }, (title) => { this.typed = { ...this.typed, title }; }),
        ...(failure?.code === 'SIGN_IN_NEEDED' ? [{ id: 'signIn', label: 'Sign-in…', run: () => this.open({ at: 'signIn' }) }]
          : failure ? [{ id: 'again', label: 'Load the teams again', run: () => this.readTeams() }] : []),
        { id: 'create', label: 'Create it', decides: true, run: () => this.create(team) },
      ],
    };
  }

  private teamView(): View<unknown> {
    const { known = [] } = this.teams;
    const chosen = linearTeamOf(known, this.typed.team);
    return {
      title: 'Team of the new issue',
      lines: [],
      rows: known.map((team) => ({
        id: team.id,
        label: teamName(team),
        right: team.id === chosen?.id ? 'chosen' : undefined,
        run: () => {
          this.typed = { ...this.typed, team: team.id };
          this.back();
        },
      })),
    };
  }

  private create(team: LinearTeam | undefined): void {
    const { typed, page } = this;
    if (!team || !typed.title) {
      this.say(failedNotice('Fill in the team and the title first.'));
      return;
    }
    this.work('Creating the issue', async () => {
      const { identifier } = await createLinearIssue(this.ask, team, typed.title).catch((err: unknown) => {
        if (refusalOf(err) === 'SIGN_IN_NEEDED' && !this.isOver() && this.page === page) this.open({ at: 'signIn' });
        throw err;
      });
      // What was typed since then stays.
      if (this.typed === typed) this.typed = { ...typed, title: '' };
      this.list = this.readList();
      if (!this.isOver() && this.page === page) this.back();
      return `Created the issue ${identifier}`;
    });
  }

  private signInView(): View<unknown> {
    return {
      title: 'Sign-in for Linear',
      lines: [],
      rows: [
        ...signInRows(LINEAR_SIGN_IN, {
          typed: this.signIn,
          inEnvironment: this.inEnvironment,
          field: (field, save) => this.field(field, save),
          fill: (part) => { this.signIn = { ...this.signIn, ...part }; },
        }),
        { id: 'save', label: 'Save', decides: true, run: () => this.saveSignIn() },
      ],
    };
  }

  private saveSignIn(): void {
    const { signIn, page } = this;
    const entered = filledIn(signIn);
    if (Object.keys(entered).length === 0) {
      this.say(failedNotice('Fill in the key first.'));
      return;
    }
    this.work('Saving', async () => {
      const note = await storeKeys(this.call, entered);
      if (this.signIn === signIn) this.signIn = {};
      // Another key can belong to a workspace with other teams.
      this.shownTeam = undefined;
      this.list = this.readList();
      this.readTeams();
      if (!this.isOver() && this.page === page) this.back();
      return note ? `Saved the sign-in for Linear. ${note}` : 'Saved the sign-in for Linear';
    });
  }
}

export function openLinearScreen(tui: TuiSessionState, actions: Actions): void {
  new LinearScreen(tui, actions).begin();
}
