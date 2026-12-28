/** Issues on Jira as pages of the terminal app: first the open ones of the user, then what they look for, and a new one of any type its project has. */
import {
  createJiraIssue,
  JIRA_SIGN_IN,
  JIRA_TITLE_HELP,
  jiraProjectsOf,
  jiraSearchFor,
  jiraSignInOf,
  jiraTitleProblem,
  jiraTypeOf,
  keyFieldHelp,
  loadsByItself,
  readJiraIssues,
  readNamesInEnvironment,
  refusalOf,
  storeKeys,
  whyNotDone,
  type JiraIssue,
  type JiraIssueTypes,
  type NewJiraIssue,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { firstChars, typedSecret } from '@goodvibes/contracts';
import { withModule } from './modal-keys/loaders.ts';
import { failedNotice } from './modals/notice.ts';
import { copyText, headed, openInBrowser } from './page-parts.ts';
import { READ_AHEAD } from './paged-rows.ts';
import { PagesScreen, type ChangeKind, type Row, type View } from './pages.ts';
import { failureOf, ServiceList, warned, type Failure } from './service-list.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'start' | 'new' | 'types' | 'signIn' } | { readonly at: 'item'; readonly item: JiraIssue };
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

/** What an issue can be in one project, once that is read. */
interface TypesOfProject {
  known?: JiraIssueTypes;
  failure?: Failure;
}

const JIRA_MODULE = 'tracker-jira';
const ROW_CHARS = 200;

class JiraScreen extends PagesScreen<Page> {
  readonly name = 'Issues on Jira';
  private searched = '';
  private list: ServiceList<JiraIssue>;
  /** What stands above that list. */
  private above: { readonly note?: string | undefined } = {};
  private typed: NewJiraIssue = { project: '', title: '' };
  /** Those of the project that is filled in. */
  private types: TypesOfProject | undefined;
  private signIn: Readonly<Record<string, string>> = {};
  /** The keys that are taken from the environment GoodVibes was started with. */
  private inEnvironment: readonly string[] = [];

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'start' });
    this.list = this.readList();
  }

  begin(): void {
    this.show();
    // The list has asked for its first page already.
    this.asks(JIRA_MODULE);
    void readNamesInEnvironment(this.call).then((names) => this.keepingRows(() => { this.inEnvironment = names; }));
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  private readonly ask: ProgramRpcCall = (method, params, options) => (
    withModule(this.tui, JIRA_MODULE, () => this.call(method, params, options))
  );

  private readList(): ServiceList<JiraIssue> {
    const search = jiraSearchFor(this.searched);
    const above: { note?: string | undefined } = {};
    this.above = above;
    return new ServiceList(
      this.searched ? 'Issues found' : 'Your open issues',
      async (cursor) => {
        const page = await readJiraIssues(this.ask, search, cursor);
        if (cursor === '') above.note = page.note;
        return page;
      },
      (change) => this.keepingRows(change),
    );
  }

  private look(searched: string): void {
    this.searched = searched.trim();
    this.list = this.readList();
    this.renderNow();
  }

  private readTypes(): void {
    const { project } = this.typed;
    const types: TypesOfProject = {};
    this.types = project ? types : undefined;
    if (project) {
      this.ask('jira.issueTypes.list', { projectKey: project }).then(
        (known) => this.keepingRows(() => { types.known = known as JiraIssueTypes; }),
        (err: unknown) => this.keepingRows(() => { types.failure = failureOf(err); }),
      );
    }
    this.renderNow();
  }

  /** Once the service is back, what could not be loaded without it is loaded. */
  override onChanges(kind?: ChangeKind): void {
    if (kind !== undefined) return;
    if (loadsByItself(this.list.failure?.problem ?? '')) this.list.goOn();
    if (loadsByItself(this.types?.failure?.problem ?? '')) this.readTypes();
  }

  protected override selected(page: Page, index: number): void {
    if (page.at === 'start' && this.list.rest === 'more' && index >= this.startView().rows.length - READ_AHEAD) this.list.goOn();
  }

  protected override isFilledIn({ at }: Page): boolean {
    if (at === 'new') return `${this.typed.title}${this.typed.parent ?? ''}` !== '';
    return at === 'signIn' && JIRA_SIGN_IN.some(({ key, isSecret }) => isSecret && this.signIn[key]);
  }

  protected override drop({ at }: Page): void {
    if (at === 'signIn') this.signIn = {};
  }

  protected view(page: Page): View<unknown> {
    switch (page.at) {
      case 'start': return this.startView();
      case 'item': return this.itemView(page.item);
      case 'new': return this.newView();
      case 'types': return this.typesView();
      case 'signIn': return this.signInView();
    }
  }

  private startView(): View<unknown> {
    const { list, searched } = this;
    const needsSignIn = list.failure?.code === 'SIGN_IN_NEEDED';
    const signIn: Row<unknown> = { id: 'signIn', label: 'Sign-in…', run: () => this.open({ at: 'signIn' }) };
    return {
      title: '',
      lines: [
        ...(this.above.note ? [{ text: this.above.note }] : []),
        ...list.lines(searched ? 'No issue fits.' : 'No open issue is assigned to you.'),
      ],
      rows: [
        ...(needsSignIn ? [signIn] : []),
        { id: 'new', label: 'New issue…', run: () => this.openNew() },
        { id: 'search', label: 'Search…', detail: searched || undefined, run: () => this.askWhatFor() },
        ...(searched ? [{ id: 'mine', label: 'Show your open issues', run: () => this.look('') }] : []),
        ...(needsSignIn ? [] : [signIn]),
        ...headed(list.items.length > 0 ? `${list.label} (${list.count})` : list.label, list.rows((item) => ({
          id: `issue:${item.id}`,
          label: `${item.key} ${firstChars(item.summary, ROW_CHARS)}`,
          right: item.status,
          run: () => this.open({ at: 'item', item }),
        }))),
      ],
    };
  }

  private askWhatFor(): void {
    this.edit({
      label: 'Search for issues on Jira',
      help: 'Words, the key of an issue as ENG-12, or JQL.',
      before: this.searched,
      enter: 'search',
      save: (_, text) => {
        this.screen.editor = undefined;
        this.look(text);
      },
    });
  }

  private itemView({ key, summary, status, url }: JiraIssue): View<unknown> {
    const say = (notice: string): void => this.say(notice);
    return {
      title: `${key} ${firstChars(summary, ROW_CHARS)}`,
      lines: [{ text: status }, ...(url ? [{ text: url }] : [])],
      rows: url ? [
        { id: 'browse', label: 'Open it in the browser', run: () => openInBrowser(this.tui, url, say) },
        { id: 'copy', label: 'Copy its address', run: () => copyText(this.tui, url, 'the address', say) },
      ] : [{ id: 'copy', label: 'Copy its key', run: () => copyText(this.tui, key, 'the key', say) }],
    };
  }

  private fillIn(part: Partial<NewJiraIssue>): void {
    this.typed = { ...this.typed, ...part };
  }

  private openNew(): void {
    const [only, ...others] = jiraProjectsOf(this.list.items);
    // What was dropped is gone. The next issue is often one for the same project.
    this.fillIn({ project: this.typed.project || (others.length === 0 && only ? only : ''), title: '', parent: undefined });
    this.open({ at: 'new' });
    if (!this.types?.known) this.readTypes();
  }

  private newView(): View<unknown> {
    const { typed, types } = this;
    const { known, failure } = types ?? {};
    const issueType = known && jiraTypeOf(known, typed.type);
    return {
      title: 'New issue on Jira',
      lines: failure ? warned(whyNotDone('The types of issues could not be loaded', failure.problem)) : [],
      rows: [
        this.field({ id: 'project', label: 'Project', value: typed.project, help: 'Its key, with which the numbers of its issues begin, as ENG.' }, (text) => {
          const project = text.toUpperCase();
          if (project === typed.project) return;
          // Another project has other types and other issues.
          this.fillIn({ project, type: undefined, parent: undefined });
          this.readTypes();
        }),
        {
          id: 'type',
          label: 'Type',
          detail: issueType?.name ?? (failure ? 'not loaded' : types ? 'Loading…' : 'depends on the project'),
          run: () => {
            if (known) this.open({ at: 'types' }, Math.max(0, known.issueTypes.findIndex(({ id }) => id === issueType?.id)));
            else if (!types) this.say(failedNotice('Fill in the project first.'));
          },
        },
        ...(issueType?.isSubtask ? [
          this.field({ id: 'parent', label: 'Issue it belongs to', value: typed.parent ?? '', help: 'Its key, as ENG-12.' }, (parent) => this.fillIn({ parent })),
        ] : []),
        this.field({ id: 'title', label: 'Title', value: typed.title, help: JIRA_TITLE_HELP }, (title) => this.fillIn({ title })),
        ...(failure ? [{ id: 'again', label: 'Load the types again', run: () => this.readTypes() }] : []),
        { id: 'create', label: 'Create it', decides: true, run: () => this.create(issueType?.isSubtask === true) },
      ],
    };
  }

  private typesView(): View<unknown> {
    const known = this.types?.known;
    const chosen = known && jiraTypeOf(known, this.typed.type);
    return {
      title: `Type of the new issue in ${this.typed.project}`,
      lines: [],
      rows: (known?.issueTypes ?? []).map(({ id, name, isSubtask }) => ({
        id,
        label: name,
        right: id === chosen?.id ? 'chosen' : undefined,
        run: () => {
          this.fillIn({ type: id, ...(isSubtask ? {} : { parent: undefined }) });
          this.back();
        },
      })),
    };
  }

  private create(isSubtask: boolean): void {
    const { typed, types } = this;
    if (!typed.project || !typed.title) {
      this.say(failedNotice('Fill in the project and the title first.'));
      return;
    }
    const titleProblem = jiraTitleProblem(typed.title);
    if (titleProblem !== undefined) {
      this.say(failedNotice(titleProblem));
      return;
    }
    if (isSubtask && !typed.parent) {
      this.say(failedNotice('Fill in the issue it belongs to first.'));
      return;
    }
    const { page } = this;
    this.work('Creating the issue', async () => {
      const { key } = await createJiraIssue(this.ask, typed, types?.known).catch((err: unknown) => {
        if (refusalOf(err) === 'SIGN_IN_NEEDED' && !this.isOver() && this.page === page) this.open({ at: 'signIn' });
        throw err;
      });
      // What was typed since then stays.
      if (this.typed === typed) this.fillIn({ title: '' });
      this.look(this.searched);
      if (!this.isOver() && this.page === page) this.back();
      return `Created the issue ${key}`;
    });
  }

  private signInView(): View<unknown> {
    const { signIn } = this;
    return {
      title: 'Sign-in for Jira',
      lines: [{ text: 'What is left empty stays as it is stored.' }],
      rows: [
        ...JIRA_SIGN_IN.map((field) => {
          const { key, label, isSecret = false } = field;
          return this.field(
            { id: key, label, value: signIn[key] ?? '', help: keyFieldHelp(field, this.inEnvironment), whenEmpty: 'not changed', isSecret },
            (text) => { this.signIn = { ...this.signIn, [key]: isSecret ? typedSecret(text) : text }; },
          );
        }),
        { id: 'save', label: 'Save', decides: true, run: () => this.saveSignIn() },
      ],
    };
  }

  private saveSignIn(): void {
    const { signIn, page } = this;
    if (!Object.values(signIn).some(Boolean)) {
      this.say(failedNotice('Fill in what you want to change first.'));
      return;
    }
    this.work('Saving', async () => {
      const note = await storeKeys(this.call, jiraSignInOf(signIn));
      if (this.signIn === signIn) this.signIn = {};
      this.look(this.searched);
      this.readTypes();
      if (!this.isOver() && this.page === page) this.back();
      return note ? `Saved the sign-in for Jira. ${note}` : 'Saved the sign-in for Jira';
    });
  }
}

export function openJiraScreen(tui: TuiSessionState, actions: Actions): void {
  new JiraScreen(tui, actions).begin();
}
