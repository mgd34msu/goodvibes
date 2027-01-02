import { randomUUID } from 'node:crypto';
import { type CommitOutcome, type CommitResult, type CommitState, unrefTimer } from '@goodvibes/contracts';
import {
  assertSafeWorkspaceDir, buildSanitizedEnv, CommitHookRun, findCommitHooks, hookLabel, HooksUnderWay, processName, type CommitHookEnd, type CommitHooks,
} from '@goodvibes/sandbox';
import {
  commitDate, findCommitOf, forgetOldCommitNotes, isStillCommitting, readCommitNote, writeCommitNote, type CommitNote,
} from './commit-notes.ts';
import { buildHardenedGitEnv, discoverRepoLayout } from './hardening.ts';
import { commitStaged, execHardenedGit, isGitContained, unstageHookChanges, type VcsContainmentOptions } from './index.ts';

/** How long hooks have to put things in order when the service itself ends, as long as the programs it runs. */
const LAST_GRACE_MS = 5_000;

export interface UserCommitOptions {
  /** Whether the user trusts a folder, and which folder says so: a worktree goes by its project. */
  readonly trustOf?: ((folder: string) => { readonly folder: string; readonly isTrusted: boolean }) | undefined;
  /** The user has switched the sandbox off. */
  readonly isSandboxOff?: (() => boolean) | undefined;
}

interface Place {
  readonly worktree: string;
  readonly gitDir: string;
  readonly gitFolder: string;
}

interface CommitUnderWay {
  readonly id: string;
  readonly startedAt: number;
  readonly hooks: CommitHooks;
  readonly hookRun: HooksUnderWay | undefined;
  /** Ends the waiting for other work at the index, as long as Git has not begun. */
  readonly waits: AbortController;
  hasBegun: boolean;
  stoppedBy: 'You' | 'GoodVibes' | null;
}

interface EndedCommit {
  readonly outcome: CommitOutcome;
  /** See `CommitNote`. */
  readonly isCutOff: boolean;
}

/** How often to look whether Git has ended that a service before this one has started. */
const LOOK_AGAIN_MS = 250;

const NO_HOOKS: CommitHooks = { folder: '', programs: [], skipped: [] };

/**
 * The commits the user makes in the web app and the terminal app. In a folder that the user trusts, the hooks of the
 * repository and those in the user's own Git settings run around them as they do for `git commit`. Every other use of Git
 * in GoodVibes goes without hooks.
 */
export class UserCommits {
  private readonly underWay = new Map<string, CommitUnderWay>();
  private readonly ended = new Map<string, EndedCommit>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly looks = new Map<string, Promise<unknown>>();
  private readonly ending = new AbortController();

  constructor(
    private readonly containment: VcsContainmentOptions,
    private readonly options: UserCommitOptions,
  ) {}

  private placeOf(cwd: string): Place | undefined {
    const { worktreeRoot, gitDir, commonDir } = discoverRepoLayout(cwd);
    return worktreeRoot && gitDir ? { worktree: worktreeRoot, gitDir, gitFolder: commonDir ?? gitDir } : undefined;
  }

  private findHooks(place: Place): Promise<CommitHooks> {
    return findCommitHooks(place.worktree, place.gitFolder, buildHardenedGitEnv(buildSanitizedEnv(process.env)), this.ending.signal);
  }

  private trustOf(cwd: string): { readonly folder: string; readonly isTrusted: boolean } {
    return this.options.trustOf?.(cwd) ?? { folder: cwd, isTrusted: false };
  }

  /**
   * Commits what is staged in the folder. Two commits in one worktree go one after the other. Asked again with the same
   * `id`, because the answer got lost, it tells how that commit ended.
   */
  commit(rawCwd: string, message: string, id: string = randomUUID()): Promise<CommitResult> {
    const cwd = assertSafeWorkspaceDir(rawCwd, 'git working directory');
    const place = this.placeOf(cwd);
    if (!place) return commitStaged(cwd, message, this.containment);
    void this.look(cwd, place);
    return this.next(place, async () => {
      const known = this.ended.get(place.worktree);
      const { outcome } = known?.outcome.id === id && !known.isCutOff ? known : await this.commitIn(cwd, place, message, id);
      if ('error' in outcome) throw new Error(outcome.error);
      return outcome.result;
    });
  }

  /** One thing after the other in each worktree. */
  private next<T>(place: Place, work: () => Promise<T>): Promise<T> {
    const done = (this.queues.get(place.worktree) ?? Promise.resolve()).then(work);
    const settled = done.catch(() => {}).then(() => {
      if (this.queues.get(place.worktree) === settled) this.queues.delete(place.worktree);
    });
    this.queues.set(place.worktree, settled);
    return done;
  }

  private end(place: Place, note: CommitNote | undefined, ended: EndedCommit): EndedCommit {
    this.ended.set(place.worktree, ended);
    if (note) writeCommitNote(place.gitDir, { ...note, ...ended });
    return ended;
  }

  /**
   * Finds out, once for each worktree, about the last commit that a service before this one has made or begun there. Git
   * goes on by itself when the service is killed: then the commit is under way here as well.
   */
  private look(cwd: string, place: Place): Promise<unknown> {
    let look = this.looks.get(place.worktree);
    if (look) return look;
    look = Promise.resolve();
    const note = readCommitNote(place.gitDir);
    if (note?.outcome) {
      const { outcome, leftTree } = note;
      this.ended.set(place.worktree, { outcome, isCutOff: note.isCutOff ?? false });
      if (leftTree !== undefined && 'result' in outcome) void this.next(place, () => this.seeToTheIndex(cwd, place, note, leftTree, outcome));
    } else if (note) {
      const { id, startedAt, hooks, runFolder, git } = note;
      const hookRun = runFolder === undefined ? undefined : new HooksUnderWay(runFolder, hooks.programs, git === undefined ? undefined : Number.parseInt(git, 10));
      const under: CommitUnderWay = { id, startedAt, hooks, hookRun, waits: new AbortController(), hasBegun: true, stoppedBy: null };
      const isUnderWay = isStillCommitting(note);
      if (isUnderWay) this.underWay.set(place.worktree, under);
      const end = this.next(place, () => this.seeToItsEnd(cwd, place, note, under));
      if (!isUnderWay) look = end;
    }
    this.looks.set(place.worktree, look);
    return look;
  }

  /** Does what a service before this one had no time for: it ended while other work at the index was under way. */
  private async seeToTheIndex(cwd: string, place: Place, note: CommitNote, leftTree: string, outcome: Extract<CommitOutcome, { result: unknown }>): Promise<void> {
    try {
      if (!await unstageHookChanges(cwd, leftTree, outcome.result.sha, this.containment, this.ending.signal)) return;
      this.end(place, { ...note, leftTree: undefined }, { outcome, isCutOff: false });
    } catch (err) {
      this.end(place, { ...note, leftTree: undefined }, { outcome: { id: note.id, error: err instanceof Error ? err.message : String(err) }, isCutOff: false });
    }
  }

  private async seeToItsEnd(cwd: string, place: Place, note: CommitNote, under: CommitUnderWay): Promise<void> {
    while (isStillCommitting(note)) await new Promise((go) => { setTimeout(go, LOOK_AGAIN_MS); });
    const { id, meant } = note;
    try {
      const made = await findCommitOf(cwd, note, this.containment);
      const isDone = !made || !meant || await unstageHookChanges(cwd, meant, made.sha, this.containment, this.ending.signal);
      const refusal = made ? undefined : describeRefusal(under);
      this.end(place, isDone ? note : { ...note, leftTree: meant }, made
        ? { outcome: { id, result: describeCommit(made, under, true) }, isCutOff: false }
        : { outcome: { id, error: refusal ?? 'GoodVibes ended during this commit. Nothing was committed.' }, isCutOff: refusal === undefined || under.stoppedBy === 'GoodVibes' });
    } catch (err) {
      this.end(place, note, { outcome: { id, error: err instanceof Error ? err.message : String(err) }, isCutOff: false });
    } finally {
      this.underWay.delete(place.worktree);
      under.hookRun?.finish();
    }
  }

  private async commitIn(cwd: string, place: Place, message: string, id: string): Promise<EndedCommit> {
    let under: CommitUnderWay | undefined;
    let note: CommitNote | undefined;
    try {
      const [hooks, head] = await Promise.all([
        this.findHooks(place),
        execHardenedGit(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], { ...this.containment, signal: this.ending.signal }),
      ]);
      const { isTrusted } = this.trustOf(cwd);
      if (hooks.fault && isTrusted) {
        throw new Error(`Git can't use the hooks in its settings for this folder. Nothing was committed.\n\n${hooks.fault}`);
      }
      const hookRun = hooks.programs.length > 0 && isTrusted
        ? await CommitHookRun.prepare({ hooks, worktree: place.worktree, gitFolder: place.gitFolder, contained: isGitContained(this.containment), useSandbox: !this.options.isSandboxOff?.() })
        : undefined;
      const startedAt = Date.now();
      const waits = new AbortController();
      const committing: CommitUnderWay = { id, startedAt, hooks, hookRun, waits, hasBegun: false, stoppedBy: null };
      under = committing;
      this.underWay.set(place.worktree, under);
      // From here on, `dispose()` stops it.
      this.ending.signal.throwIfAborted();
      forgetOldCommitNotes();
      const begun: CommitNote = { id, startedAt, parent: head.ok ? head.stdout.trim() : null, hooks, runFolder: hookRun?.folder };
      note = begun;
      writeCommitNote(place.gitDir, begun);
      const { leftTree, ...made } = await commitStaged(cwd, message, {
        ...this.containment,
        hookRun,
        date: commitDate(startedAt),
        waits: waits.signal,
        ending: this.ending.signal,
        onBegin: () => {
          waits.signal.throwIfAborted();
          committing.hasBegun = true;
        },
        onStart: (pid, meant) => writeCommitNote(place.gitDir, { ...begun, git: processName(pid) ?? undefined, meant }),
      });
      return this.end(place, { ...note, leftTree }, { outcome: { id, result: describeCommit(made, under) }, isCutOff: false });
    } catch (err) {
      const error = (under && describeRefusal(under)) ?? (err instanceof Error ? err.message : String(err));
      return this.end(place, note, { outcome: { id, error }, isCutOff: this.ending.signal.aborted });
    } finally {
      this.underWay.delete(place.worktree);
      under?.hookRun?.finish();
    }
  }

  /** Which hooks there are, whether they run, what is not signed, and how the commit in this folder goes on. With an `id` also how that commit ended. */
  async state(rawCwd: string, id?: string): Promise<CommitState> {
    const cwd = assertSafeWorkspaceDir(rawCwd, 'git working directory');
    const place = this.placeOf(cwd);
    if (place) await this.look(cwd, place);
    const under = place && this.underWay.get(place.worktree);
    const hooks = under?.hooks ?? (place ? await this.findHooks(place) : NO_HOOKS);
    const trust = this.trustOf(cwd);
    const outcome = place && this.ended.get(place.worktree)?.outcome;
    const running = under?.hookRun?.running();
    return {
      hooks: hooks.programs.map(hookLabel),
      skippedHooks: hooks.skipped,
      isTrusted: trust.isTrusted,
      trustFolder: trust.folder,
      ...(hooks.signsCommits ? { signatureLeftOut: true } : {}),
      run: under
        ? { id: under.id, hook: running ? hookLabel(running) : null, startedAt: under.startedAt, isStopping: under.stoppedBy !== null }
        : null,
      outcome: outcome && outcome.id === id ? outcome : null,
    };
  }

  /**
   * Ends the hook that runs. It may put things in order first, unless `force` is set. A commit that still waits for other work
   * at the index isn't made. Says whether there was something to stop.
   */
  stop(rawCwd: string, force: boolean): boolean {
    const cwd = assertSafeWorkspaceDir(rawCwd, 'git working directory');
    const place = this.placeOf(cwd);
    if (place) void this.look(cwd, place);
    const under = place && this.underWay.get(place.worktree);
    if (!under || (under.hasBegun && !under.hookRun)) return false;
    under.stoppedBy ??= 'You';
    under.waits.abort(new Error('You stopped the commit. Nothing was committed.'));
    under.hookRun?.stop(force);
    return true;
  }

  /** Stops the commits that are being made. What they have not committed stays staged. */
  async dispose(): Promise<void> {
    this.ending.abort(new Error('GoodVibes is ending. Nothing was committed.'));
    const end = (force: boolean): void => {
      for (const under of this.underWay.values()) {
        under.stoppedBy ??= 'GoodVibes';
        under.waits.abort(this.ending.signal.reason);
        under.hookRun?.stop(force);
      }
    };
    end(false);
    const timer = setTimeout(() => end(true), LAST_GRACE_MS);
    unrefTimer(timer);
    await Promise.all(this.queues.values());
    clearTimeout(timer);
  }
}

const printed = (hooks: readonly CommitHookEnd[]): string => hooks.map(({ output }) => output).filter(Boolean).join('\n');

function theHooks(hooks: readonly CommitHookEnd[], the: 'the' | 'The' = 'the'): string {
  const labels = hooks.map(({ program }) => hookLabel(program));
  const last = labels.pop();
  return labels.length === 0 ? `${the} hook ${last}` : `${the} hooks ${labels.join(', ')} and ${last}`;
}

/** With `isLeft`, a service before this one has begun the commit. */
function describeCommit(made: Pick<CommitResult, 'sha' | 'summary'>, { hooks, hookRun, stoppedBy }: CommitUnderWay, isLeft = false): CommitResult {
  const ended = hookRun?.ended() ?? [];
  const hookOutput = printed(ended);
  const failed = ended.filter(({ code }) => code !== 0);
  const cutOff = isLeft ? hookRun?.running() : null;
  const afterwards = failed.length > 0
    ? stoppedBy ? `${stoppedBy} stopped ${theHooks(failed.slice(-1))}.` : `${theHooks(failed, 'The')} ended with an error.`
    : cutOff ? `The hook ${hookLabel(cutOff)} was cut off when GoodVibes ended.` : undefined;
  return {
    ...made,
    ...(hookOutput ? { hookOutput } : {}),
    ...(afterwards ? { afterwards } : {}),
    ...(!hookRun && hooks.programs.length > 0 ? { hooksLeftOut: hooks.programs.map(hookLabel) } : {}),
    ...(hooks.signsCommits ? { signatureLeftOut: true } : {}),
  };
}

/** Says why there is no commit when hooks are the reason, with what they have printed. */
function describeRefusal({ hookRun, stoppedBy }: CommitUnderWay): string | undefined {
  const refused = hookRun?.ended().filter(({ program, code }) => program.at !== 'post-commit' && code !== 0) ?? [];
  if (refused.length === 0) return undefined;
  const output = printed(refused);
  const what = stoppedBy ? `${stoppedBy} stopped ${theHooks(refused.slice(-1))}` : `${theHooks(refused, 'The')} refused the commit`;
  const noReason = refused.length === 1 ? 'It gave no reason.' : 'They gave no reason.';
  return `${what}. Nothing was committed.${output ? `\n\n${output}` : stoppedBy ? '' : ` ${noReason}`}`;
}
