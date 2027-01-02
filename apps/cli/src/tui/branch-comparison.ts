/** Two Git branches of the project as pages of the terminal app: which files differ between them, and the changed lines of each. */
import { branchName } from '@goodvibes/client-runtime';
import { describeChangesError, loadBranchChanges, loadCutFile, type BranchPair } from './git-changes.ts';
import type { ChangedFileEntry } from './modals/changes-diff.ts';
import { headed } from './page-components.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { sessionFolder, type TuiSessionState } from './tui-state.ts';

type Side = keyof BranchPair;
type Page =
  | { readonly at: 'start' }
  | { readonly at: 'branch'; readonly side: Side }
  | { readonly at: 'file'; readonly path: string };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

const SIDES = { baseRef: 'From', targetRef: 'To' } as const;

const linesOf = ({ added, removed }: Pick<ChangedFileEntry, 'added' | 'removed'>): string => `+${added.toLocaleString()} -${removed.toLocaleString()}`;

class BranchComparison extends PagesScreen<Page> {
  readonly name = 'Changes';
  /** Missing until they are read. */
  private branches: readonly string[] | undefined;
  private checkedOut = '';
  private pair: BranchPair = { baseRef: '', targetRef: '' };
  private files: readonly ChangedFileEntry[] | undefined;
  private problem: string | undefined;
  /** Counts the readings; only the newest one is shown. */
  private turn = 0;
  private readonly cwd: string;

  constructor(tui: TuiSessionState, renderNow: () => void, private readonly goBack: () => void) {
    super(tui, renderNow, { at: 'start' });
    this.cwd = sessionFolder(tui);
  }

  begin(): void {
    this.show();
    void this.load();
  }

  protected leave(): void {
    if (!this.isOver()) this.goBack();
  }

  /** Only after the connection was gone: Git says nothing by itself. */
  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined) void this.load();
  }

  private readonly ask = <T>(method: string, params: Record<string, unknown>): Promise<T> => this.call(method, params) as Promise<T>;

  /** Reads which branches there are, and what differs between the chosen ones. */
  private async load(): Promise<void> {
    const turn = ++this.turn;
    try {
      const { current, branches: all } = await this.ask<{ readonly current: string; readonly branches: readonly string[] }>('git.branches', { cwd: this.cwd });
      if (turn !== this.turn) return;
      // Without a branch that is checked out it is the commit that is compared.
      const branches = current && !all.includes(current) ? [current, ...all] : all;
      const checkedOut = current || branches[0] || 'HEAD';
      const { baseRef, targetRef } = this.pair;
      this.keepingRows(() => {
        this.branches = branches;
        this.checkedOut = checkedOut;
        this.pair = {
          baseRef: branches.includes(baseRef) ? baseRef : branches.find((branch) => branch !== checkedOut) ?? checkedOut,
          targetRef: branches.includes(targetRef) ? targetRef : checkedOut,
        };
      });
      const files = await loadBranchChanges(this.ask, this.cwd, this.pair);
      if (turn === this.turn) this.put(files, undefined);
    } catch (err) {
      if (turn === this.turn) this.put(undefined, describeChangesError(err));
    }
  }

  private put(files: readonly ChangedFileEntry[] | undefined, problem: string | undefined): void {
    this.keepingRows(() => {
      this.files = files;
      this.problem = problem;
    });
    const { page } = this;
    if (page.at === 'file') this.loadLines(page.path);
  }

  private choose(side: Side, branch: string): void {
    this.back();
    if (this.pair[side] === branch) return;
    this.pair = { ...this.pair, [side]: branch };
    this.readAgain();
  }

  private readAgain(): void {
    this.files = undefined;
    this.problem = undefined;
    this.renderNow();
    void this.load();
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'start': return this.startView();
      case 'branch': return this.branchView(page.side);
      case 'file': return this.fileView(page.path);
    }
  }

  private startView(): View {
    const { branches, files, pair, problem } = this;
    const { baseRef, targetRef } = pair;
    const side = (of: Side): Row => ({
      id: of,
      label: SIDES[of],
      detail: branchName(pair[of], true),
      right: this.noteOf(pair[of]),
      run: () => this.open({ at: 'branch', side: of }, Math.max(0, branches?.indexOf(pair[of]) ?? 0)),
    });
    const said = problem !== undefined ? { text: problem, isWarning: true }
      : files === undefined ? { text: 'Loading…' }
        : baseRef === targetRef ? { text: branches && branches.length > 1 ? 'Choose two branches to compare.' : 'There is only one branch here, so there is nothing to compare it with.' }
          : files.length === 0 ? { text: `${branchName(targetRef, true)} has no changes that ${branchName(baseRef)} doesn't have.` }
            : undefined;
    return {
      title: 'Compare Branches',
      lines: said ? [said] : [],
      rows: [
        ...(branches && branches.length > 0 ? [side('baseRef'), side('targetRef')] : []),
        ...(files || problem !== undefined ? [{ id: 'again', label: 'Read them again', run: () => this.readAgain() }] : []),
        ...headed(files?.length === 1 ? '1 changed file' : `${files?.length.toLocaleString()} changed files`, (files ?? []).map((file): Row => ({
          id: `file:${file.path}`,
          label: file.path,
          detail: file.what,
          right: linesOf(file),
          run: () => {
            this.open({ at: 'file', path: file.path });
            this.loadLines(file.path);
          },
        }))),
      ],
    };
  }

  /** The commit that is checked out says so in its name. */
  private readonly noteOf = (branch: string): string | undefined => (branch === this.checkedOut && branch !== 'HEAD' ? 'checked out' : undefined);

  private branchView(side: Side): View {
    const { search } = this.screen;
    const wanted = search.trim().toLowerCase();
    const found = (this.branches ?? []).filter((branch) => branchName(branch).toLowerCase().includes(wanted));
    return {
      title: `${SIDES[side]} Branch`,
      lines: found.length === 0 ? [{ text: 'No branch has this in its name.' }] : [],
      search,
      rows: found.map((branch): Row => ({
        id: branch,
        label: branchName(branch, true),
        detail: this.noteOf(branch),
        right: branch === this.pair[side] ? '✓' : undefined,
        run: () => this.choose(side, branch),
      })),
    };
  }

  private fileView(path: string): View {
    const file = this.files?.find((one) => one.path === path);
    if (!file) return { title: path, lines: [{ text: this.problem ?? (this.files ? 'It does not differ any more.' : 'Loading…'), isWarning: this.problem !== undefined }], rows: [] };
    const missing = file.isCut ? 'Loading…' : file.noLines;
    return {
      title: path,
      lines: [{ text: [file.what, linesOf(file)].filter(Boolean).join(' · ') }, ...(missing ? [{ text: missing }] : [])],
      rows: [],
      diff: file.isCut ? undefined : file.hunks,
    };
  }

  /** Reads the lines of a file that did not fit in with those of the others. */
  private loadLines(path: string): void {
    const { files, turn } = this;
    const file = files?.find((one) => one.path === path);
    if (!file?.isCut) return;
    void loadCutFile(this.ask, this.cwd, this.pair, file)
      .catch((err: unknown): ChangedFileEntry => ({ ...file, isCut: undefined, hunks: undefined, noLines: describeChangesError(err) }))
      .then((whole) => {
        if (turn !== this.turn) return;
        this.files = this.files?.map((one) => (one.path === path ? whole : one));
        if (!this.isOver()) this.renderNow();
      });
  }
}

/** `goBack` shows again what was open before. */
export function openBranchComparison(tui: TuiSessionState, renderNow: () => void, goBack: () => void): void {
  new BranchComparison(tui, renderNow, goBack).begin();
}
