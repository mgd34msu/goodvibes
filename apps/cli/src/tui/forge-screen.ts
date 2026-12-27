/**
 * Pull requests, issues and checks at GitHub, GitLab and the like, as pages of the terminal app, with the forms to send
 * something there. It begins with the repository of the open project.
 */
import {
  branchFor,
  FORGE_VERDICTS,
  FORGES,
  keyFieldHelp,
  loadsByItself,
  readNamesInEnvironment,
  refusalOf,
  whyNotDone,
  whyNotLoaded,
  type Forge,
  type ForgeCheck,
  type ForgeItem,
  type ForgeList,
  type NewPullRequest,
  type ProgramRpcCall,
  type Verdict,
} from '@goodvibes/client-runtime';
import { firstChars, typedSecret, type ProjectRemotes, type RefusalCode, type RemoteRepository } from '@goodvibes/contracts';
import { eachListPage } from '@goodvibes/contracts/paged-list';
import { openWithDesktop } from './full-table.ts';
import { withModule } from './modal-keys/loaders.ts';
import { doneNotice, failedNotice } from './modals/notice.ts';
import { copyText, headed } from './page-parts.ts';
import { READ_AHEAD } from './paged-rows.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { sessionFolder, type TuiSessionActions, type TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'start' }
  | { readonly at: 'repository' | 'checks' | 'new' | 'signIn'; readonly shown: Repository }
  | { readonly at: 'list'; readonly shown: Repository; readonly list: Rows }
  | { readonly at: 'item' | 'review' | 'verdict'; readonly shown: Repository; readonly item: ForgeItem; readonly canBeReviewed: boolean };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

interface Failure {
  readonly problem: string;
  readonly code: RefusalCode | undefined;
}

const ROW_CHARS = 200;

const failureOf = (err: unknown): Failure => ({ problem: whyNotLoaded(err), code: refusalOf(err) });
const lower = (text: string): string => `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
const warned = (text: string | undefined): View['lines'] => (text === undefined ? [] : [{ text, isWarning: true }]);

/** A list of a forge, which hands it out page by page without saying how many there are. */
class Rows {
  items: readonly ForgeItem[] = [];
  /** What is missing after the last one: a page that is on its way, the next one, one that did not come, or none. */
  rest: 'loading' | 'more' | 'failed' | 'none' = 'loading';
  failure: Failure | undefined;
  private tryAgain: (() => void) | undefined;
  private readonly pages = eachListPage(async (cursor) => {
    for (;;) {
      try {
        return await this.readPage(cursor);
      } catch (err) {
        await new Promise<void>((resolve) => {
          this.tryAgain = resolve;
          this.change(() => {
            this.rest = 'failed';
            this.failure = failureOf(err);
          });
        });
      }
    }
  }, ({ id }: ForgeItem) => id);

  constructor(
    readonly label: string,
    private readonly readPage: (cursor: string) => ReturnType<ForgeList['readPage']>,
    /** Changes what is shown and draws it. */
    private readonly change: (change: () => void) => void,
  ) {
    void this.readNext();
  }

  /** Reads the next page, or the one that did not come. */
  goOn(): void {
    if (this.rest !== 'more' && this.rest !== 'failed') return;
    const hasFailed = this.rest === 'failed';
    this.change(() => {
      this.rest = 'loading';
      this.failure = undefined;
    });
    if (hasFailed) this.tryAgain?.();
    else void this.readNext();
  }

  private async readNext(): Promise<void> {
    const page = await this.pages.next();
    this.change(() => {
      if (!page.done) this.items = [...this.items, ...page.value.items];
      this.rest = page.done || page.value.nextCursor === undefined ? 'none' : 'more';
    });
    if (this.items.length === 0) this.goOn();
  }

  /** How many there are, as far as that is known. */
  get count(): string {
    if (this.failure && this.items.length === 0) return 'not loaded';
    if (this.items.length === 0) return this.rest === 'none' ? 'none' : '…';
    return this.rest === 'none' ? String(this.items.length) : `more than ${this.items.length}`;
  }
}

/** A repository that is looked at, with what was read of it and what is typed for it. */
class Repository {
  lists: readonly Rows[] = [];
  checks: readonly ForgeCheck[] | undefined;
  checksFailure: Failure | undefined;
  typed: { readonly title: string; readonly from: string; readonly into: string; readonly description: string };
  review: { readonly verdict: Verdict; readonly text: string } = { verdict: 'COMMENT', text: '' };
  signIn: Readonly<Record<string, string>>;

  constructor(
    readonly forge: Forge,
    readonly name: string,
    /** The branch that is checked out, when it is the repository this branch belongs to. */
    readonly branch: string | undefined,
    /** Where it is, when a remote of the project leads to it. */
    readonly at: RemoteRepository | undefined,
    from: string,
  ) {
    this.typed = { title: '', from, into: at?.mainBranch ?? 'main', description: '' };
    this.signIn = this.isElsewhere && at ? { [forge.serverField]: at.server } : {};
  }

  /** It is on another server than the one GoodVibes is set up for. */
  get isElsewhere(): boolean {
    return this.at?.isSetUp === false;
  }

  /** What was refused, once for all lists that had the same answer. */
  get problems(): readonly string[] {
    const failures = [...this.lists.map(({ failure }) => failure), this.checksFailure];
    return [...new Set(failures.flatMap((failure) => (failure && !isMissingThere(failure) && failure.code !== 'BRANCH_NOT_THERE' ? [failure.problem] : [])))];
  }
}

/** This server has nothing of the kind, as a Bitbucket of one's own has no issues. */
const isMissingThere = (failure: Failure | undefined): boolean => failure?.code === 'NOT_ON_THIS_SERVER';

class ForgeScreen extends PagesScreen<Page> {
  readonly name = 'Pull Requests and Issues';
  private remotes: ProjectRemotes | undefined;
  private problem: string | undefined;
  /** The keys that are taken from the environment GoodVibes was started with. */
  private inEnvironment: readonly string[] = [];

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'start' });
  }

  begin(): void {
    this.show();
    void this.load();
    void readNamesInEnvironment(this.call).then((names) => this.keepingRows(() => { this.inEnvironment = names; }));
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  /** Those of the open chat's project. */
  private readRemotes(): Promise<ProjectRemotes> {
    return this.client.call<ProjectRemotes>('git.remotes', { cwd: sessionFolder(this.tui) });
  }

  private async load(): Promise<void> {
    this.problem = undefined;
    try {
      const remotes = await this.readRemotes();
      this.keepingRows(() => { this.remotes = remotes; });
    } catch (err) {
      this.keepingRows(() => {
        this.remotes = { repositories: [] };
        this.problem = whyNotLoaded(err);
      });
    }
    const [only, ...others] = this.own;
    // With a single one there is nothing to choose.
    if (only && others.length === 0 && !this.isOver() && this.page.at === 'start' && !this.isTouched && !this.screen.editor) this.look(only.forge, only.name);
  }

  /** The repositories of the project, each once. */
  private get own(): ReadonlyArray<{ readonly forge: Forge; readonly name: string; readonly at: RemoteRepository }> {
    const known = new Set<string>();
    return (this.remotes?.repositories ?? []).flatMap((at) => {
      const forge = FORGES.find(({ id }) => id === at.forge);
      const name = forge?.writeRepository(at) ?? '';
      if (!forge || known.has(`${forge.id} ${name}`)) return [];
      known.add(`${forge.id} ${name}`);
      return [{ forge, name, at }];
    });
  }

  private look(forge: Forge, name: string): void {
    const first = this.remotes?.repositories[0];
    const at = this.remotes?.repositories.find((one) => one.forge === forge.id && forge.writeRepository(one) === name);
    const branch = this.remotes?.branch;
    const shown = new Repository(forge, name, at && at === first ? branch : undefined, at, branchFor(at, first, branch));
    this.open({ at: 'repository', shown });
    if (!shown.isElsewhere) this.read(shown);
  }

  private callFor({ moduleId }: Forge): ProgramRpcCall {
    return (method, params, options) => withModule(this.tui, moduleId, () => this.call(method, params, options));
  }

  private readList(shown: Repository, { label, readPage }: ForgeList): Rows {
    const call = this.callFor(shown.forge);
    return new Rows(label, (cursor) => readPage(call, shown.name, cursor), (change) => this.keepingRows(change));
  }

  private read(shown: Repository): void {
    shown.lists = shown.forge.lists.map((list) => this.readList(shown, list));
    this.readChecks(shown);
    this.renderNow();
  }

  private readChecks(shown: Repository): void {
    const { forge, name, branch } = shown;
    shown.checks = undefined;
    shown.checksFailure = undefined;
    forge.readChecks?.(this.callFor(forge), name, branch).then(
      (checks) => this.keepingRows(() => { shown.checks = [...checks].sort((a, b) => rank(a) - rank(b)); }),
      (err: unknown) => this.keepingRows(() => { shown.checksFailure = failureOf(err); }),
    );
  }

  /** Once the service is back, what could not be loaded without it is loaded. */
  override onChanges(kind?: ChangeKind): void {
    if (kind !== undefined) return;
    if (loadsByItself(this.problem ?? '')) void this.load();
    for (const shown of new Set(this.screen.path.flatMap(({ page }) => (page.at === 'start' ? [] : [page.shown])))) {
      for (const list of shown.lists) if (loadsByItself(list.failure?.problem ?? '')) list.goOn();
      if (loadsByItself(shown.checksFailure?.problem ?? '')) this.readChecks(shown);
    }
  }

  protected override selected(page: Page, index: number): void {
    if (page.at === 'list' && page.list.rest === 'more' && index >= page.list.items.length - READ_AHEAD) page.list.goOn();
  }

  protected override isFilledIn(page: Page): boolean {
    if (page.at === 'new') return `${page.shown.typed.title}${page.shown.typed.description}`.trim() !== '';
    if (page.at === 'review') return page.shown.review.text.trim() !== '';
    return page.at === 'signIn' && page.shown.forge.signIn.some(({ key, isSecret }) => isSecret && page.shown.signIn[key]);
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'start': return this.startView();
      case 'repository': return this.repositoryView(page.shown);
      case 'list': return this.listView(page.shown, page.list);
      case 'checks': return this.checksView(page.shown);
      case 'item': return this.itemView(page);
      case 'review': return this.reviewView(page);
      case 'verdict': return this.verdictView(page);
      case 'new': return this.newView(page.shown);
      case 'signIn': return this.signInView(page.shown);
    }
  }

  private startView(): View {
    const { problem, remotes, own } = this;
    if (!remotes) return { title: '', lines: [{ text: 'Loading…' }], rows: [] };
    return {
      title: '',
      lines: [
        ...warned(problem === undefined ? undefined : whyNotDone('The repositories of this project could not be loaded', problem)),
        ...(own.length === 0 && problem === undefined ? [{ text: 'This project belongs to no repository on a service GoodVibes knows. Choose one to look at another repository.' }] : []),
      ],
      rows: [
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.load() }]),
        ...headed('This project', own.map(({ forge, name }) => ({
          id: `own:${forge.id}:${name}`, label: name, right: forge.name, run: () => this.look(forge, name),
        }))),
        ...headed(own.length > 0 ? 'Another repository' : 'Repository', FORGES.map((forge) => ({
          id: `forge:${forge.id}`, label: `On ${forge.name}…`, run: () => this.lookAtAnother(forge),
        }))),
      ],
    };
  }

  private lookAtAnother(forge: Forge): void {
    this.edit({
      label: `Repository on ${forge.name}`,
      help: `Written as ${forge.example}.`,
      before: '',
      enter: 'look at it',
      problemOf: (text) => (text.trim() === '' || forge.isRepository(text) ? undefined : `A repository on ${forge.name} is written as ${forge.example}.`),
      save: (_, text) => {
        if (!text.trim()) return;
        this.screen.editor = undefined;
        this.look(forge, text.trim());
      },
    });
  }

  private repositoryView(shown: Repository): View {
    const { forge, name, branch, lists, checks, checksFailure, problems, at } = shown;
    const title = `${name} on ${forge.name}`;
    const signIn: Row = { id: 'signIn', label: 'Sign-in…', run: () => this.open({ at: 'signIn', shown }) };
    if (shown.isElsewhere) {
      return {
        title,
        lines: warned(`This repository is on ${at?.server ?? 'another server'}, and GoodVibes isn't set up for that server. It uses one server for ${forge.name} at a time, so this one replaces any other.`),
        rows: [signIn],
      };
    }
    const failed = checks?.filter(({ hasFailed }) => hasFailed).length ?? 0;
    const passed = checks?.filter(({ hasPassed }) => hasPassed).length ?? 0;
    const others = (checks?.length ?? 0) - failed - passed;
    const counted = [failed > 0 ? `${failed} failed` : '', others > 0 ? `${others} without a result` : '', passed > 0 ? `${passed} passed` : ''].filter(Boolean).join(', ');
    const needsSignIn = [...lists.map(({ failure }) => failure), checksFailure].some((failure) => failure?.code === 'SIGN_IN_NEEDED');
    return {
      title,
      lines: problems.flatMap((problem) => warned(problem)),
      rows: [
        ...(needsSignIn ? [signIn] : []),
        ...(problems.length > 0 ? [{ id: 'again', label: 'Try again', run: () => this.read(shown) }] : []),
        ...lists.flatMap((list): Row[] => (isMissingThere(list.failure) ? [] : [{
          id: `list:${list.label}`, label: list.label, right: list.count, run: () => this.open({ at: 'list', shown, list }),
        }])),
        ...(forge.readChecks && !isMissingThere(checksFailure) ? [{
          id: 'checks',
          label: branch === undefined ? 'Checks' : `Checks of ${branch}`,
          right: checksFailure ? (checksFailure.code === 'BRANCH_NOT_THERE' ? 'not there yet' : 'not loaded') : checks ? counted || 'none' : '…',
          isDanger: failed > 0,
          run: () => this.open({ at: 'checks', shown }),
        }] : []),
        ...headed('Do', [
          { id: 'new', label: `New ${forge.pullRequest}…`, run: () => this.open({ at: 'new', shown }) },
          ...(needsSignIn ? [] : [signIn]),
        ]),
      ],
    };
  }

  private listView(shown: Repository, list: Rows): View {
    const { items, rest, failure } = list;
    const canBeReviewed = shown.forge.sendReview !== undefined && list === shown.lists[0];
    return {
      title: `${list.label} of ${shown.name}`,
      lines: [
        ...(failure ? warned(whyNotDone(`${items.length > 0 ? 'The rest' : 'This'} could not be loaded`, failure.problem)) : []),
        ...(items.length > 0 || failure ? [] : [{ text: rest === 'none' ? `There are no ${lower(list.label)}.` : 'Loading…' }]),
      ],
      rows: [
        ...items.map((item): Row => ({
          id: `item:${item.id}`,
          label: `${item.name} ${firstChars(item.title, ROW_CHARS)}`,
          right: item.state,
          run: () => this.open({ at: 'item', shown, item, canBeReviewed }),
        })),
        ...(failure ? [{ id: 'again', label: 'Try again', run: () => list.goOn() }] : []),
        ...(!failure && items.length > 0 && rest !== 'none' ? [{
          id: 'more', label: rest === 'loading' ? 'More are loading…' : 'Show more', isMuted: rest === 'loading', run: () => list.goOn(),
        }] : []),
      ],
    };
  }

  private checksView({ name, branch, checks, checksFailure }: Repository): View {
    return {
      title: branch === undefined ? `Checks of ${name}` : `Checks of ${branch}`,
      lines: checksFailure
        ? [{ text: checksFailure.problem, isWarning: checksFailure.code !== 'BRANCH_NOT_THERE' }]
        : checks?.length ? [] : [{ text: checks ? 'There are no checks.' : 'Loading…' }],
      rows: (checks ?? []).map(({ name: label, state, url, hasFailed }, at): Row => ({
        id: `check:${at}:${label}`, label, right: state, isDanger: hasFailed, ...(url ? { run: () => this.browse(url) } : {}),
      })),
    };
  }

  private itemView({ shown, item, canBeReviewed }: Extract<Page, { at: 'item' | 'review' | 'verdict' }>): View {
    return {
      title: `${item.name} ${firstChars(item.title, ROW_CHARS)}`,
      lines: [{ text: `${shown.name} on ${shown.forge.name}: ${item.state}` }, { text: item.url }],
      rows: [
        { id: 'browse', label: 'Open it in the browser', run: () => this.browse(item.url) },
        { id: 'copy', label: 'Copy its address', run: () => copyText(this.tui, item.url, 'the address', (notice) => this.say(notice)) },
        ...(canBeReviewed ? [{ id: 'review', label: 'Review it…', run: () => this.open({ at: 'review', shown, item, canBeReviewed }) }] : []),
      ],
    };
  }

  private reviewView(page: Extract<Page, { at: 'item' | 'review' | 'verdict' }>): View {
    const { shown, item } = page;
    const { verdict, text } = shown.review;
    const isOptional = verdict === 'APPROVE';
    return {
      title: `Review of ${item.name}`,
      lines: [{ text: item.title }],
      rows: [
        { id: 'verdict', label: 'What it says', right: verdictLabel(verdict), run: () => this.open({ ...page, at: 'verdict' }) },
        this.field({ id: 'text', label: 'Text', value: text, whenEmpty: isOptional ? 'if you like' : 'missing', isLong: true }, (written) => { shown.review = { verdict, text: written }; }),
        {
          id: 'send',
          label: 'Send the review',
          decides: true,
          run: () => {
            if (!isOptional && !text.trim()) this.say(failedNotice('Write what you want to say first.'));
            else this.sendReview(shown, item);
          },
        },
      ],
    };
  }

  private sendReview(shown: Repository, item: ForgeItem): void {
    const { forge, name, review } = shown;
    const { sendReview } = forge;
    if (!sendReview) return;
    this.work('Sending your review', async () => {
      await this.sending(shown, () => sendReview(this.callFor(forge), name, { number: item.id, verdict: review.verdict, text: review.text.trim() }));
      // What was written since then stays.
      if (shown.review === review) shown.review = { verdict: 'COMMENT', text: '' };
      if (!this.isOver() && this.page.at === 'review' && this.page.item === item) this.back();
      return `Your review of ${item.name} is on ${forge.name}`;
    });
  }

  private verdictView({ shown }: Extract<Page, { at: 'item' | 'review' | 'verdict' }>): View {
    return {
      title: 'What the review says',
      lines: [],
      rows: FORGE_VERDICTS.map(([verdict, label]): Row => ({
        id: verdict,
        label,
        right: verdict === shown.review.verdict ? 'chosen' : undefined,
        run: () => {
          shown.review = { ...shown.review, verdict };
          this.back();
        },
      })),
    };
  }

  private newView(shown: Repository): View {
    const { forge, name, typed } = shown;
    const type = (part: Partial<Repository['typed']>): void => { shown.typed = { ...shown.typed, ...part }; };
    return {
      title: `New ${forge.pullRequest} in ${name}`,
      lines: [],
      rows: [
        this.field({ id: 'title', label: 'Title', value: typed.title }, (title) => type({ title })),
        this.field({ id: 'from', label: 'Branch with the changes', value: typed.from }, (from) => type({ from })),
        this.field({ id: 'into', label: 'Branch they go into', value: typed.into }, (into) => type({ into })),
        this.field({ id: 'description', label: 'Description', value: typed.description, whenEmpty: 'if you like', isLong: true }, (description) => type({ description })),
        { id: 'create', label: 'Create it', decides: true, run: () => this.create(shown) },
      ],
    };
  }

  private create(shown: Repository): void {
    const { forge, name, typed } = shown;
    const pullRequest: NewPullRequest = {
      title: typed.title.trim(), sourceBranch: typed.from.trim(), targetBranch: typed.into.trim(), description: typed.description.trim(),
    };
    if (!pullRequest.title || !pullRequest.sourceBranch || !pullRequest.targetBranch) {
      this.say(failedNotice('Fill in the title and both branches first.'));
      return;
    }
    this.work(`Creating the ${forge.pullRequest}`, async () => {
      const created = await this.sending(shown, () => forge.createPullRequest(this.callFor(forge), name, pullRequest));
      if (shown.typed === typed) shown.typed = { ...typed, title: '', description: '' };
      const [first] = forge.lists;
      if (first) shown.lists = [this.readList(shown, first), ...shown.lists.slice(1)];
      if (!this.isOver() && this.page.at === 'new' && this.page.shown === shown) this.back();
      return `Created the ${forge.pullRequest} ${created.name}`;
    });
  }

  private signInView(shown: Repository): View {
    const { forge, signIn } = shown;
    return {
      title: `Sign-in for ${forge.name}`,
      lines: [{
        text: shown.isElsewhere ? 'What is stored now is for another server and is not sent to this one.' : 'What is left empty stays as it is stored.',
      }],
      rows: [
        ...forge.signIn.map((field) => {
          const { key, label, isSecret = false } = field;
          return this.field(
            { id: key, label, value: signIn[key] ?? '', help: keyFieldHelp(field, this.inEnvironment), whenEmpty: 'not changed', isSecret },
            (text) => { shown.signIn = { ...shown.signIn, [key]: isSecret ? typedSecret(text) : text }; },
          );
        }),
        { id: 'save', label: 'Save', decides: true, run: () => this.saveSignIn(shown) },
      ],
    };
  }

  /** What can't be sent without a sign-in leads to the fields for it, also where all can be read without one. */
  private async sending<T>(shown: Repository, send: () => Promise<T>): Promise<T> {
    const { page } = this;
    try {
      return await send();
    } catch (err) {
      if (refusalOf(err) === 'SIGN_IN_NEEDED' && !this.isOver() && this.page === page) this.open({ at: 'signIn', shown });
      throw err;
    }
  }

  private saveSignIn(shown: Repository): void {
    const { forge, name, signIn } = shown;
    if (!Object.values(signIn).some(Boolean)) {
      this.say(failedNotice('Fill in what you want to change first.'));
      return;
    }
    const secret = forge.signIn.find(({ isSecret }) => isSecret);
    if (shown.isElsewhere && secret && !signIn[secret.key]) {
      this.say(failedNotice(`Fill in the ${lower(secret.label)} for this server first.`));
      return;
    }
    this.work('Saving', async () => {
      const note = await forge.saveSignIn(this.callFor(forge), signIn);
      if (shown.signIn === signIn) shown.signIn = {};
      // Which server is set up may be another one now.
      this.remotes = await this.readRemotes().catch(() => this.remotes);
      if (!this.isOver() && this.page.at === 'signIn' && this.page.shown === shown) {
        const isSetUp = this.own.every((one) => one.forge !== forge || one.name !== name || one.at.isSetUp);
        if (isSetUp && !shown.isElsewhere) {
          this.back();
          this.read(shown);
        } else {
          this.back(this.screen.path.length - 1);
          this.look(forge, name);
        }
      }
      return note ? `Saved the sign-in for ${forge.name}. ${note}` : `Saved the sign-in for ${forge.name}`;
    });
  }

  private browse(url: string): void {
    const isOpen = /^https?:\/\//i.test(url) && (this.tui.deps.openFile?.(url) ?? openWithDesktop(url, this.tui.cwd));
    this.say(isOpen ? doneNotice('It opens in the browser') : failedNotice(`No browser could be opened. The address is ${url}`));
  }
}

/** Those that failed come first, those that passed last. */
const rank = ({ hasFailed, hasPassed }: ForgeCheck): number => (hasFailed ? 0 : hasPassed ? 2 : 1);

const verdictLabel = (verdict: Verdict): string => FORGE_VERDICTS.find(([one]) => one === verdict)?.[1] ?? '';

export function openForgeScreen(tui: TuiSessionState, actions: Actions): void {
  new ForgeScreen(tui, actions).begin();
}
