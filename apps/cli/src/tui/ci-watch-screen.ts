/** The branches whose checks GoodVibes watches, as pages of the terminal app: watch one, look at it now, and stop that. */
import { whyNotDone, whyNotLoaded, type ProgramRpcCall } from '@goodvibes/client-runtime';
import {
  askingPauseText, WATCHED_BRANCH_WORDS, watchedCheckWords, watchEndText, whatWatchDoes, type AskingPause, type WatchedCheck,
} from '@goodvibes/client-runtime/ci-check-text';
import {
  branchToWatch, WATCHED_FORGES, watchedForgeName, type BranchToWatch, type TypedBranchToWatch,
} from '@goodvibes/client-runtime/watched-branch-form';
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

type Page = { readonly at: 'list' | 'new' | 'forge' } | { readonly at: 'watch' | 'stop'; readonly watch: Watch };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

const MODULE = 'mod-ci-watch';

const nameOf = ({ owner, repo, ref }: Watch): string => `${owner}/${repo} · ${ref}`;
const standing = ({ endedBy, retiredAt, lastStatus }: Watch): string => (retiredAt ? watchEndText(endedBy) : WATCHED_BRANCH_WORDS[lastStatus]);

class WatchedChecksScreen extends PagesScreen<Page> {
  readonly name = 'Watched Checks';
  private watches: readonly Watch[] | undefined;
  private pauses: readonly AskingPause[] = [];
  private problem: string | undefined;
  private remotes: ProjectRemotes | undefined;
  private typed: TypedBranchToWatch = {};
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
      case 'forge': return this.forgeView();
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
          detail: `${watch.ref} · ${watchedForgeName(watch.forge)}`,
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
    const { forge, repository, branch, otherServer, isOfOpenProject, complete } = branchToWatch(this.remotes, this.typed);
    const isWritten = (text: string): boolean => branchToWatch(undefined, { forge: forge.id, repository: text }).complete !== undefined;
    return {
      title: 'Watch the checks of a branch',
      lines: [
        ...(otherServer === undefined ? [] : [{
          text: `This repository is on ${otherServer}, and GoodVibes isn't set up for that server. It uses one server for ${forge.name} at a time.`,
          isWarning: true,
        }]),
        { text: whatWatchDoes(isOfOpenProject ? 'the open project' : undefined) },
      ],
      rows: [
        { id: 'forge', label: 'Where the repository is', right: forge.name, run: () => this.open({ at: 'forge' }) },
        this.field({
          id: 'repository', label: 'Repository', value: repository, help: `As ${forge.writtenAs}.`,
          problemOf: (text) => (text.trim() === '' || isWritten(text) ? undefined : `It is written as ${forge.writtenAs}`),
        }, (text) => { this.typed = { ...this.typed, repository: text || undefined }; }),
        this.field({ id: 'branch', label: 'Branch or commit', value: branch, whenEmpty: 'the main branch' }, (text) => { this.typed = { ...this.typed, branch: text || undefined }; }),
        ...(complete ? [{ id: 'watch', label: 'Watch', decides: true, run: () => this.watch(complete) }] : []),
      ],
    };
  }

  private forgeView(): View {
    const { forge } = branchToWatch(this.remotes, this.typed);
    return {
      title: 'Where the repository is',
      lines: [],
      rows: WATCHED_FORGES.map(({ id, name }): Row => ({
        id,
        label: name,
        right: id === forge.id ? 'chosen' : undefined,
        run: () => {
          this.typed = { ...this.typed, forge: id };
          this.back();
        },
      })),
    };
  }

  private watch(complete: NonNullable<BranchToWatch['complete']>): void {
    const back = this.backFromHere();
    this.work('One moment', async () => {
      await this.ask('ci.watch.add', { from: { cwd: sessionFolder(this.tui) }, ...complete });
      this.typed = {};
      back();
      await this.load();
      return `Watching the checks of ${complete.owner}/${complete.repo}`;
    });
  }

  private watchView(watch: Watch): View {
    const { lastError, updatedAt, retiredAt, failingChecks = [] } = watch;
    const checks = this.checks.get(watch.id);
    const failed = failingChecks.map((name): Row => ({ id: `failed:${name}`, label: name, right: 'failed', isDanger: true }));
    return {
      title: nameOf(watch),
      lines: [
        { text: `At ${watchedForgeName(watch.forge)}: ${standing(watch)}${updatedAt ? `, as of ${dayOrTime(updatedAt)}` : ''}` },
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
