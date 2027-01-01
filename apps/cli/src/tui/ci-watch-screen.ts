/** The branches on GitHub whose checks GoodVibes watches, as pages of the terminal app: watch one, look at it now, and stop that. */
import { whyNotDone, whyNotLoaded, type ProgramRpcCall } from '@goodvibes/client-runtime';
import {
  askingPauseText, WATCHED_BRANCH_WORDS, watchedCheckWords, watchEndText, whatWatchDoes, type AskingPause, type WatchedCheck,
} from '@goodvibes/client-runtime/ci-check-text';
import type { ProjectRemotes } from '@goodvibes/contracts';
import type { WatchedChecks } from '../module-list-text.ts';
import { withModule } from './modal-keys/loaders.ts';
import { dayOrTime } from './modals/mail.ts';
import { askFirst, headed, openInBrowser } from './page-components.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { sessionFolder, type TuiSessionState } from './tui-state.ts';

interface Watch extends WatchedChecks {
  readonly updatedAt?: number | undefined;
  readonly retiredAt?: number | undefined;
}

type Page = { readonly at: 'list' | 'new' } | { readonly at: 'watch' | 'stop'; readonly watch: Watch };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

const MODULE = 'mod-ci-watch';
const REPOSITORY = /^\s*([^/\s]+)\s*\/\s*([^/\s]+)\s*$/;

const nameOf = ({ owner, repo, ref }: Watch): string => `${owner}/${repo} · ${ref}`;
const standing = ({ endedBy, retiredAt, lastStatus }: Watch): string => (retiredAt ? watchEndText(endedBy) : WATCHED_BRANCH_WORDS[lastStatus]);

class WatchedChecksScreen extends PagesScreen<Page> {
  readonly name = 'Watched Checks';
  private watches: readonly Watch[] | undefined;
  private pauses: readonly AskingPause[] = [];
  private problem: string | undefined;
  private remotes: ProjectRemotes | undefined;
  private typed: { readonly repository?: string | undefined; readonly branch?: string | undefined } = {};
  /** What the last look at each of them has found. */
  private readonly checks = new Map<string, readonly WatchedCheck[]>();

  constructor(tui: TuiSessionState, renderNow: () => void, private readonly goBack: () => void, private readonly wanted: string | undefined) {
    super(tui, renderNow, { at: 'list' });
  }

  begin(): void {
    this.show();
    void this.load().then(() => {
      const watch = this.watches?.find(({ id }) => id === this.wanted);
      if (watch && !this.isOver() && this.page.at === 'list' && !this.isTouched) this.open({ at: 'watch', watch });
    });
    // Without them, both are typed
    void this.call('git.remotes', { cwd: sessionFolder(this.tui) }).then((remotes) => this.keepingRows(() => { this.remotes = remotes as ProjectRemotes; }), () => {});
  }

  protected leave(): void {
    if (!this.isOver()) this.goBack();
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined) void this.load();
  }

  private readonly ask: ProgramRpcCall = (method, params, options) => withModule(this.tui, MODULE, () => this.call(method, params, options));

  private async load(): Promise<void> {
    try {
      const { targets, pauses = [] } = await this.ask('ci.watch.list', { includeRetired: true, isOpened: true }) as {
        readonly targets: readonly Watch[]; readonly pauses?: readonly AskingPause[];
      };
      this.keepingRows(() => Object.assign(this, { watches: targets, pauses, problem: undefined }));
    } catch (err) {
      this.keepingRows(() => { this.problem = whyNotLoaded(err); });
    }
  }

  /** The repository and the branch of the open project, until others are typed. */
  private get filledIn(): { readonly repository: string; readonly branch: string } {
    const [own] = (this.remotes?.repositories ?? []).flatMap((one) => (one.forge === 'github' && one.isSetUp ? [one] : []));
    return {
      repository: this.typed.repository ?? (own ? `${own.owner}/${own.repo}` : ''),
      branch: this.typed.branch ?? (own ? this.remotes?.branch ?? own.mainBranch : undefined) ?? 'main',
    };
  }

  protected override isFilledIn(page: Page): boolean {
    return page.at === 'new' && Object.values(this.typed).some((text) => text !== undefined);
  }

  protected override drop(): void {
    this.typed = {};
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'list': return this.listView();
      case 'new': return this.newView();
      case 'watch': return this.watchView(this.watches?.find(({ id }) => id === page.watch.id) ?? page.watch);
      case 'stop': return askFirst({
        title: 'Stop watching?',
        about: `GoodVibes no longer looks at the checks of ${nameOf(page.watch)}.`,
        label: 'Stop watching',
        back: () => this.back(),
        act: () => this.stop(page.watch),
      });
    }
  }

  private listView(): View {
    const { watches, problem, pauses } = this;
    return {
      title: '',
      lines: [
        ...(problem === undefined ? [] : [{ text: whyNotDone('The watched checks could not be loaded', problem), isWarning: true }]),
        ...pauses.map((pause) => ({ text: askingPauseText(pause), isWarning: true })),
        ...(problem !== undefined || watches?.length ? [] : [{ text: watches ? 'No checks are watched yet.' : 'Loading…' }]),
      ],
      rows: [
        { id: 'new', label: 'Watch the checks of a branch…', run: () => this.open({ at: 'new' }) },
        ...headed('Branches', (watches ?? []).map((watch): Row => ({
          id: watch.id,
          label: `${watch.owner}/${watch.repo}`,
          detail: watch.ref,
          right: standing(watch),
          isMuted: watch.retiredAt !== undefined,
          isDanger: watch.retiredAt === undefined && watch.lastStatus === 'failing',
          run: () => this.open({ at: 'watch', watch }),
        }))),
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.load() }]),
      ],
    };
  }

  private newView(): View {
    const { repository, branch } = this.filledIn;
    const [, owner = '', repo = ''] = REPOSITORY.exec(repository) ?? [];
    const isOpenProject = this.remotes?.repositories.some((one) => one.forge === 'github' && `${one.owner}/${one.repo}`.toLowerCase() === `${owner}/${repo}`.toLowerCase());
    return {
      title: 'Watch the checks of a branch',
      lines: [{ text: whatWatchDoes(isOpenProject ? 'the open project' : undefined) }],
      rows: [
        this.field({
          id: 'repository', label: 'Repository', value: repository, help: 'As owner/name.',
          problemOf: (text) => (text.trim() === '' || REPOSITORY.test(text) ? undefined : 'It is written as owner/name'),
        }, (text) => { this.typed = { ...this.typed, repository: text || undefined }; }),
        this.field({ id: 'branch', label: 'Branch or commit', value: branch }, (text) => { this.typed = { ...this.typed, branch: text || undefined }; }),
        ...(owner && branch.trim() ? [{ id: 'watch', label: 'Watch', decides: true, run: () => this.watch(owner, repo, branch.trim()) }] : []),
      ],
    };
  }

  private watch(owner: string, repo: string, ref: string): void {
    const back = this.backFromHere();
    this.work('One moment', async () => {
      await this.ask('ci.watch.add', { from: { cwd: sessionFolder(this.tui) }, owner, repo, ref });
      this.typed = {};
      back();
      await this.load();
      return `Watching the checks of ${owner}/${repo}`;
    });
  }

  private watchView(watch: Watch): View {
    const { lastError, updatedAt, retiredAt, failingChecks = [] } = watch;
    const checks = this.checks.get(watch.id);
    const failed = failingChecks.map((name): Row => ({ id: `failed:${name}`, label: name, right: 'failed', isDanger: true }));
    return {
      title: nameOf(watch),
      lines: [
        { text: `${standing(watch)}${updatedAt ? `, as of ${dayOrTime(updatedAt)}` : ''}` },
        ...(lastError ? [{ text: `The last look failed: ${lastError}`, isWarning: true }] : []),
      ],
      rows: [
        ...(retiredAt === undefined ? [{ id: 'look', label: 'Look now', run: () => this.look(watch) }] : []),
        { id: 'stop', label: 'Stop watching…', isDanger: true, run: () => this.open({ at: 'stop', watch }) },
        ...headed('Checks', checks ? checks.map((check, at): Row => ({
          id: `check:${at}`,
          label: check.name,
          right: watchedCheckWords(check),
          isDanger: watchedCheckWords(check) === 'failed',
          ...(check.detailsUrl ? { run: () => openInBrowser(this.tui, check.detailsUrl!, (notice) => this.say(notice)) } : {}),
        })) : failed),
      ],
    };
  }

  private look(watch: Watch): void {
    this.work('Looking', async () => {
      const { target, checks = [] } = await this.ask('ci.watch.check', { id: watch.id }) as { readonly target: Watch; readonly checks?: readonly WatchedCheck[] };
      this.keepingRows(() => { this.checks.set(watch.id, [...checks].sort((a, b) => Number(a.conclusion === 'success') - Number(b.conclusion === 'success'))); });
      await this.load();
      return checks.length === 0 ? 'There are no checks yet' : standing(target);
    });
  }

  private stop(watch: Watch): void {
    const back = this.backFromHere(2);
    this.work('One moment', async () => {
      await this.ask('ci.watch.remove', { id: watch.id });
      back();
      await this.load();
      return `No longer watching ${nameOf(watch)}`;
    });
  }
}

/** Shows them, or the one with this id, and gives the screen back with `goBack`. */
export function openWatchedChecks(tui: TuiSessionState, renderNow: () => void, goBack: () => void, id?: string): void {
  new WatchedChecksScreen(tui, renderNow, goBack, id).begin();
}
